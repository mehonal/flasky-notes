"""Session-scoped API for encrypted offline editing."""

import hashlib
import json
import secrets
from uuid import UUID

from flask import Blueprint, current_app, g, jsonify, request, session
from sqlalchemy.exc import SQLAlchemyError

from flasky import db
from flasky.models import UserNoteCategory
from flasky.offline_models import (
    OfflineEnrollment,
    OfflineHead,
    OfflineHistory,
    OfflineReceipt,
    OfflineSnapshot,
    Vault,
)
from flasky.services import notes
from flasky.services import offline_snapshots as snapshots
from flasky.services import revisions as rev

offline_bp = Blueprint("offline", __name__, url_prefix="/api/offline")
repair_bp = Blueprint("offline_repair", __name__, url_prefix="/api/offline-repair")
PROTOCOL = 1
SHELL = "1"


class OfflineError(Exception):
    def __init__(self, reason, status):
        self.reason = reason
        self.status = status


def _error(err):
    response = jsonify(error=err.reason)
    if err.status in (429, 503):
        response.headers["Retry-After"] = "5"
    return response, err.status


offline_bp.register_error_handler(OfflineError, _error)
repair_bp.register_error_handler(OfflineError, _error)


def _database_failure(err):
    db.session.rollback()
    current_app.logger.error("Offline database transaction failed: %s", type(err).__name__)
    return _error(OfflineError("database_retry", 503))


offline_bp.register_error_handler(SQLAlchemyError, _database_failure)
repair_bp.register_error_handler(SQLAlchemyError, _database_failure)


def no_store(response):
    if request.path.rstrip("/") in (
        "/api/offline",
        "/api/offline-repair",
    ) or request.path.startswith(("/api/offline/", "/api/offline-repair/")):
        response.headers["Cache-Control"] = "no-store"
    return response


def _uuid(value):
    try:
        if str(UUID(value)) == value:
            return value
    except (ValueError, AttributeError, TypeError):
        pass
    raise OfflineError("invalid_identifier", 400)


def _body():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise OfflineError("invalid_body", 400)
    return data


def _session_vault(*, write=False):
    if not g.user:
        raise OfflineError("reauthenticate", 401)
    if write:
        provided = request.headers.get("X-CSRFToken", "")
        expected = session.get("csrf_token")
        if not expected or not provided.isascii() or not secrets.compare_digest(expected, provided):
            raise OfflineError("csrf", 403)
        vault = rev.lock_vault(g.user)
    else:
        vault = db.session.get(Vault, g.user.id, populate_existing=True)
    if not vault or not rev.valid_session(vault):
        raise OfflineError("reauthenticate", 401)
    return vault


def _enrollment(vault, id=None, *, include_revoked=False):
    id = _uuid(id if id is not None else request.headers.get("X-Offline-Enrollment"))
    entry = db.session.get(OfflineEnrollment, (vault.user_id, id), populate_existing=True)
    if entry is None:
        raise OfflineError("not_found", 404)
    if entry.revoked and not include_revoked:
        raise OfflineError("enrollment_revoked", 403)
    return entry


def _match(vault, data, *, require_generation=True):
    if data.get("vault_id") != vault.uuid:
        raise OfflineError("not_found", 404)
    if require_generation and (
        type(data.get("key_generation")) is not int
        or data["key_generation"] != vault.key_generation
    ):
        raise OfflineError("key_generation_changed", 409)


def _get_head(vault, note_uuid):
    return (
        OfflineHead.query.filter_by(user_id=vault.user_id, kind="note", uuid=note_uuid)
        .populate_existing()
        .first()
    )


@offline_bp.get("/capability")
def capability():
    if not g.user:
        raise OfflineError("reauthenticate", 401)
    vault = db.session.get(Vault, g.user.id, populate_existing=True)
    enabled = rev.capability_enabled("OFFLINE_ENROLLMENT", vault)
    sync = rev.capability_enabled("OFFLINE_SYNC", vault)
    eligible = bool(vault and rev.valid_session(vault))
    enrollment_id = request.headers.get("X-Offline-Enrollment")
    enrollment = None
    if eligible and enrollment_id:
        enrollment = db.session.get(OfflineEnrollment, (vault.user_id, _uuid(enrollment_id)))
    result = dict(
        vault_id=vault.uuid if vault else None,
        key_generation=vault.key_generation if vault else None,
        protocol=PROTOCOL,
        shell=SHELL,
        session_eligible=eligible,
        enrollment_enabled=enabled,
        sync_enabled=sync,
        enrolled=bool(vault and vault.retain_history),
        enrollment_status=("revoked" if enrollment.revoked else "active")
        if enrollment
        else "unknown",
    )
    if eligible:
        from flasky.ui_settings import get_setting

        result.update(
            autosave=get_setting(g.user, "auto_save"),
            session_marker=hashlib.sha256(session["offline_session"].encode()).hexdigest(),
            key_salt=g.user.key_salt,
            wrapped_key=g.user.encrypted_symmetric_key,
            username=g.user.username,
            csrf_token=session.get("csrf_token"),
        )
    return jsonify(result)


@offline_bp.post("/enrollments")
def register_enrollment():
    vault = _session_vault(write=True)
    data = _body()
    _match(vault, data)
    enrollment_id = _uuid(data.get("enrollment_id"))
    entry = db.session.get(OfflineEnrollment, (vault.user_id, enrollment_id))
    if entry is None:
        if not rev.capability_enabled("OFFLINE_ENROLLMENT", vault):
            raise OfflineError("enrollment_paused", 503)
        rev.history_cipher()
        if not rev.enrollment_capacity(vault):
            raise rev.RetentionFull()
        rev.reserve(vault, rev.ENROLLMENT_BYTES)
        entry = OfflineEnrollment(user_id=vault.user_id, id=enrollment_id)
        db.session.add(entry)
        vault.retain_history = True
    result = dict(enrollment_id=enrollment_id, revoked=bool(entry.revoked))
    db.session.commit()
    return jsonify(result)


@offline_bp.delete("/enrollments/<enrollment_id>")
def revoke_enrollment(enrollment_id):
    vault = _session_vault(write=True)
    _match(vault, _body(), require_generation=False)
    entry = _enrollment(vault, enrollment_id, include_revoked=True)
    entry.revoked = True
    rev.lock_state()
    for snapshot in OfflineSnapshot.query.filter_by(user_id=vault.user_id, enrollment_id=entry.id):
        snapshots.drop_snapshot(snapshot)
    db.session.commit()
    return "", 204


def _snapshot(vault, enrollment_id, snapshot_id):
    snapshot = (
        OfflineSnapshot.query.filter_by(
            id=_uuid(snapshot_id),
            user_id=vault.user_id,
            enrollment_id=enrollment_id,
        )
        .populate_existing()
        .first()
    )
    if snapshot is None or snapshot.expires_at <= rev.utcnow():
        raise OfflineError("restart_snapshot", 410)
    return snapshot


def _page(vault, snapshot, *, manifest=False):
    index = request.args.get("page", 0, type=int)
    try:
        return jsonify(
            vault_id=vault.uuid, **snapshots.public_page(snapshot, index, manifest=manifest)
        )
    except snapshots.SnapshotExpired:
        raise OfflineError("restart_snapshot", 410) from None


@offline_bp.get("/manifest")
def manifest():
    vault = _session_vault()
    entry = _enrollment(vault)
    if request.args.get("snapshot_id"):
        return _page(vault, _snapshot(vault, entry.id, request.args["snapshot_id"]), manifest=True)
    cursor = request.args.get("cursor")
    start = request.args.get("cursor", type=int)
    if cursor is not None and (start is None or start < 0 or start > vault.sequence):
        raise OfflineError("restart_full_snapshot", 410)
    if not (
        rev.capability_enabled("OFFLINE_SYNC", vault)
        or (start is None and rev.capability_enabled("OFFLINE_ENROLLMENT", vault))
    ):
        raise OfflineError("sync_paused", 503)

    vault = rev.lock_vault(g.user)
    if not rev.valid_session(vault):
        raise OfflineError("reauthenticate", 401)
    entry = _enrollment(vault)
    try:
        snapshot = snapshots.reserve_snapshot(vault, entry, start)
    except snapshots.SnapshotCapacity:
        raise OfflineError("snapshot_busy", 429) from None
    snapshot_id, enrollment_id, needs_build = snapshot.id, entry.id, snapshot.building
    db.session.commit()

    if needs_build:
        try:
            vault = rev.lock_vault(g.user)
            snapshot = _snapshot(vault, enrollment_id, snapshot_id)
            if not rev.valid_session(vault):
                raise OfflineError("reauthenticate", 401)
            _enrollment(vault, enrollment_id)
            snapshots.build_snapshot(snapshot, vault)
            db.session.commit()
        except Exception as exc:
            db.session.rollback()
            rev.lock_state()
            snapshot = db.session.get(OfflineSnapshot, snapshot_id)
            if snapshot is not None:
                snapshots.drop_snapshot(snapshot)
            db.session.commit()
            if isinstance(exc, snapshots.SnapshotTooLarge):
                raise OfflineError("snapshot_too_large", 413) from None
            if isinstance(exc, snapshots.SnapshotExpired):
                raise OfflineError("restart_snapshot", 410) from None
            raise

    return _page(vault, _snapshot(vault, enrollment_id, snapshot_id), manifest=True)


@offline_bp.get("/snapshots/<snapshot_id>")
def snapshot_page(snapshot_id):
    vault = _session_vault()
    return _page(vault, _snapshot(vault, _enrollment(vault).id, snapshot_id))


@offline_bp.post("/snapshots/<snapshot_id>/complete")
def complete_snapshot(snapshot_id):
    vault = _session_vault(write=True)
    enrollment = _enrollment(vault)
    rev.lock_state()
    snapshot = _snapshot(vault, enrollment.id, snapshot_id)
    snapshots.drop_snapshot(snapshot)
    db.session.commit()
    return "", 204


def _note_fields(vault, data):
    if not isinstance(data, dict) or set(data) != set(rev.NOTE_FIELDS):
        raise OfflineError("invalid_note_fields", 422)
    if not snapshots.structurally_encrypted("note", data):
        raise OfflineError("invalid_envelope", 422)
    category_id = data["category_id"]
    if (
        type(category_id) is not int
        or not 1 <= category_id <= 2**31 - 1
        or not UserNoteCategory.query.filter_by(id=category_id, user_id=vault.user_id).first()
    ):
        raise OfflineError("destination_missing", 422)
    for name, limit in (("icon", 100), ("icon_color", 20)):
        value = data[name]
        if value is not None and (not isinstance(value, str) or len(value) > limit):
            raise OfflineError("invalid_note_fields", 422)
    return {**data, "properties": "{}" if data["properties"] == {} else data["properties"]}


def _create(vault, fields, note_uuid, restore_id=None):
    return notes.create_note(
        g.user,
        fields["title"],
        fields["content"],
        fields["category_id"],
        fields["properties"],
        fields["icon"],
        fields["icon_color"],
        vault=vault,
        note_uuid=note_uuid,
        restore_id=restore_id,
        verified=True,
        commit=False,
    )


def _execute(vault, data):
    note_uuid = _uuid(data.get("note_uuid"))
    kind, expected = data.get("kind"), data.get("expected_revision")
    head = _get_head(vault, note_uuid)
    if kind == "create":
        if expected is not None:
            raise OfflineError("invalid_revision", 422)
        if head:
            return dict(outcome="conflict", current=snapshots.head_metadata(head)), 409
        _create(vault, _note_fields(vault, data.get("fields")), note_uuid)
        head = _get_head(vault, note_uuid)
        return dict(outcome="committed", current=snapshots.head_metadata(head)), 201
    if kind not in ("update", "delete", "restore", "keep_server", "save_both"):
        raise OfflineError("unknown_operation", 422)
    if head is None:
        raise OfflineError("not_found", 404)
    if type(expected) is not int or expected < 1:
        raise OfflineError("invalid_revision", 422)
    if (
        head.revision != expected
        or (kind in ("update", "delete") and head.deleted)
        or (kind == "restore" and not head.deleted)
        or (not head.deleted and not head.verified)
    ):
        return dict(outcome="conflict", current=snapshots.head_metadata(head)), 409

    copy = None
    if kind == "update":
        notes.update_note(
            g.user,
            head.object_id,
            replacement=_note_fields(vault, data.get("fields")),
            commit=False,
            vault=vault,
            verified=True,
        )
    elif kind == "delete":
        notes.delete_note(g.user, head.object_id, commit=False, vault=vault)
    elif kind == "restore":
        _create(
            vault, _note_fields(vault, data.get("fields")), note_uuid, restore_id=head.object_id
        )
    elif kind == "save_both":
        copy_uuid = _uuid(data.get("copy_uuid"))
        if _get_head(vault, copy_uuid):
            raise OfflineError("copy_id_unavailable", 422)
        delete_local = data.get("delete_local", False)
        if type(delete_local) is not bool or (delete_local and head.deleted):
            raise OfflineError("invalid_review", 422)
        source = data.get("fields")
        if delete_local:
            record = snapshots.raw_record(head)
            source = {field: record[field] for field in rev.NOTE_FIELDS}
            if "destination_id" in data:
                source["category_id"] = data["destination_id"]
        _create(vault, _note_fields(vault, source), copy_uuid)
        copy = snapshots.head_metadata(_get_head(vault, copy_uuid))
        if delete_local:
            notes.delete_note(g.user, head.object_id, commit=False, vault=vault)
    result = dict(outcome="committed", current=snapshots.head_metadata(_get_head(vault, note_uuid)))
    if copy:
        result["copy"] = copy
    return result, 200


@offline_bp.post("/operations")
def operations():
    vault = _session_vault(write=True)
    _enrollment(vault)
    data = _body()
    _match(vault, data)
    operation_id = _uuid(data.get("operation_id"))
    try:
        digest = hashlib.sha256(rev.canonical(data).encode()).hexdigest()
    except (ValueError, TypeError, RecursionError):
        raise OfflineError("invalid_body", 400) from None
    receipt = db.session.get(OfflineReceipt, (vault.user_id, operation_id))
    if receipt is not None:
        if not secrets.compare_digest(receipt.digest, digest):
            raise OfflineError("operation_id_reused", 409)
        return jsonify(json.loads(receipt.result)), receipt.status
    if not rev.capability_enabled("OFFLINE_SYNC", vault):
        raise OfflineError("sync_paused", 503)
    try:
        result, status = _execute(vault, data)
    except OfflineError as err:
        result, status = dict(outcome="rejected", error=err.reason), err.status
    result["operation_id"] = operation_id
    encoded = rev.canonical(result)
    rev.reserve(vault, rev.RECEIPT_BYTES + len(encoded))
    db.session.add(
        OfflineReceipt(
            user_id=vault.user_id, id=operation_id, digest=digest, result=encoded, status=status
        )
    )
    db.session.commit()
    return jsonify(result), status


@offline_bp.get("/receipts/<operation_id>")
def get_receipt(operation_id):
    vault = _session_vault()
    _enrollment(vault)
    receipt = db.session.get(OfflineReceipt, (vault.user_id, _uuid(operation_id)))
    if receipt is None:
        raise OfflineError("receipt_pending", 404)
    return jsonify(receipt=json.loads(receipt.result), status=receipt.status)


def _history(vault, object_uuid, *, eligible):
    return OfflineHistory.query.filter_by(
        user_id=vault.user_id, note_uuid=object_uuid, offline_eligible=eligible
    )


@offline_bp.get("/history/<note_uuid>")
def history(note_uuid):
    vault = _session_vault()
    _enrollment(vault)
    if _get_head(vault, _uuid(note_uuid)) is None:
        raise OfflineError("not_found", 404)
    query = _history(vault, note_uuid, eligible=True)
    if "revision" in request.args:
        row = query.filter_by(revision=request.args.get("revision", type=int)).first()
        if row is None:
            raise OfflineError("not_found", 404)
        return jsonify(record=rev.open_history(vault, row))
    before = request.args.get("before", type=int)
    if before is not None:
        query = query.filter(OfflineHistory.revision < before)
    rows = (
        query.with_entities(OfflineHistory.revision)
        .order_by(OfflineHistory.revision.desc())
        .limit(101)
        .all()
    )
    return jsonify(
        revisions=[row.revision for row in rows[:100]],
        continuation=rows[99].revision if len(rows) > 100 else None,
    )


@offline_bp.delete("/history/<note_uuid>/<int:revision>")
def remove_history(note_uuid, revision):
    vault = _session_vault(write=True)
    _enrollment(vault)
    data = _body()
    _match(vault, data)
    if data.get("confirmed") is not True:
        raise OfflineError("confirmation_required", 422)
    row = _history(vault, _uuid(note_uuid), eligible=True).filter_by(revision=revision).first()
    if row is None:
        raise OfflineError("not_found", 404)
    # Snapshot records are materialized and never reference this history row.
    rev.reserve(vault, -rev.HISTORY_BYTES - len(row.envelope))
    db.session.delete(row)
    db.session.commit()
    return "", 204


@repair_bp.get("/records")
def needs_verification():
    vault = _session_vault()
    after = request.args.get("after", 0, type=int)
    heads = (
        OfflineHead.query.filter_by(user_id=vault.user_id, deleted=False, verified=False)
        .filter(
            OfflineHead.revision > after,
        )
        .order_by(OfflineHead.revision)
        .limit(101)
        .all()
    )
    return jsonify(
        records=[snapshots.head_metadata(head) for head in heads[:100]],
        continuation=heads[99].revision if len(heads) > 100 else None,
    )


@repair_bp.route("/records/<kind>/<int:object_id>", methods=["GET", "POST"])
def review_record(kind, object_id):
    write = request.method == "POST"
    vault = _session_vault(write=write)
    head = db.session.get(OfflineHead, (vault.user_id, kind, object_id), populate_existing=True)
    if head is None or head.deleted:
        raise OfflineError("not_found", 404)
    record = snapshots.raw_record(head)
    if not write:
        return jsonify(**snapshots.head_metadata(head), fields=record)
    data = _body()
    _match(vault, data)
    if type(data.get("revision")) is not int or data["revision"] != head.revision:
        raise OfflineError("revision_changed", 409)
    fields = data.get("fields")
    if fields is None:
        if not snapshots.structurally_encrypted(kind, record):
            raise OfflineError("invalid_envelope", 422)
        head.verified = True
    elif data.get("confirmed") is True and isinstance(fields, dict):
        if kind == "note":
            if set(fields) != {
                "title",
                "content",
                "properties",
            } or not snapshots.structurally_encrypted(kind, fields):
                raise OfflineError("invalid_envelope", 422)
            replacement = {field: fields.get(field, record[field]) for field in rev.NOTE_FIELDS}
            if replacement["properties"] == {}:
                replacement["properties"] = "{}"
            notes.update_note(
                g.user,
                object_id,
                replacement=replacement,
                vault=vault,
                verified=True,
                commit=False,
                force_history=True,
                preserve_destination=True,
            )
        else:
            if (
                set(fields) != {"name"}
                or not rev.ciphertext(fields["name"])
                or (fields["name"] is not None and len(fields["name"]) > 500)
            ):
                raise OfflineError("invalid_envelope", 422)
            rev.retain_record(vault, f"folder:{object_id}", head.revision, record)
            folder = db.session.get(UserNoteCategory, object_id)
            folder.name = fields["name"]
            rev.record_change(vault, kind, object_id, verified=True)
    else:
        raise OfflineError("confirmation_required", 422)
    result = snapshots.head_metadata(head)
    db.session.commit()
    return jsonify(result)


@repair_bp.get("/originals/<kind>/<int:object_id>")
def repair_originals(kind, object_id):
    vault = _session_vault()
    head = db.session.get(OfflineHead, (vault.user_id, kind, object_id))
    if head is None:
        raise OfflineError("not_found", 404)
    query = _history(vault, head.uuid if kind == "note" else f"folder:{object_id}", eligible=False)
    if "revision" in request.args:
        entry = query.filter_by(revision=request.args.get("revision", type=int)).first()
        if entry is None:
            raise OfflineError("not_found", 404)
        return jsonify(record=rev.open_history(vault, entry))
    before = request.args.get("before", type=int)
    if before is not None:
        query = query.filter(OfflineHistory.revision < before)
    rows = (
        query.with_entities(OfflineHistory.revision)
        .order_by(OfflineHistory.revision.desc())
        .limit(101)
        .all()
    )
    return jsonify(
        revisions=[row.revision for row in rows[:100]],
        continuation=rows[99].revision if len(rows) > 100 else None,
    )


@repair_bp.delete("/originals/<kind>/<int:object_id>/<int:revision>")
def remove_original(kind, object_id, revision):
    vault = _session_vault(write=True)
    data = _body()
    _match(vault, data)
    if data.get("confirmed") is not True:
        raise OfflineError("confirmation_required", 422)
    head = db.session.get(OfflineHead, (vault.user_id, kind, object_id))
    if head is None:
        raise OfflineError("not_found", 404)
    object_id = head.uuid if kind == "note" else f"folder:{object_id}"
    row = _history(vault, object_id, eligible=False).filter_by(revision=revision).first()
    if row is None:
        raise OfflineError("not_found", 404)
    rev.reserve(vault, -rev.HISTORY_BYTES - len(row.envelope))
    db.session.delete(row)
    db.session.commit()
    return "", 204
