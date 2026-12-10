"""Shared transaction primitives for every vault writer."""

import base64
import binascii
import json
import os
import secrets
from datetime import UTC, datetime
from uuid import uuid4

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from flask import current_app, session
from sqlalchemy import delete, func, select, update

from flasky import db
from flasky.models import User, UserNote, UserNoteCategory
from flasky.offline_models import (
    OfflineChange,
    OfflineHead,
    OfflineHistory,
    OfflineSession,
    OfflineState,
    Vault,
)


class RetentionFull(Exception):
    pass


class HistoryUnavailable(Exception):
    pass


# Account for fixed row/index overhead in addition to variable payloads.
HEAD_BYTES = 256
CHANGE_BYTES = 128
HISTORY_BYTES = 192
RECEIPT_BYTES = 256
ENROLLMENT_BYTES = 128
NOTE_FIELDS = ("title", "content", "properties", "category_id", "icon", "icon_color")


def utcnow():
    # Keep the database's existing naive UTC timestamp convention.
    return datetime.now(UTC).replace(tzinfo=None)


def canonical(value):
    return json.dumps(
        value, ensure_ascii=True, sort_keys=True, separators=(",", ":"), allow_nan=False
    )


def lock_vault(user):
    user_id = user.id
    # SQLite's legacy transaction mode does not start a DB transaction on SELECT.
    # Take the writer lock with a DML statement before any authoritative read.
    if db.session.get_bind().dialect.name == "sqlite":
        db.session.execute(update(User).where(User.id == user_id).values(id=User.id))
    fresh = db.session.execute(
        select(User)
        .where(User.id == user_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    ).scalar_one()
    vault = db.session.execute(
        select(Vault)
        .where(Vault.user_id == fresh.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    ).scalar_one_or_none()
    if vault is None:
        vault = Vault(user_id=fresh.id, uuid=str(uuid4()))
        db.session.add(vault)
        db.session.flush()
    return vault


def lock_state():
    # The migration seeds the singleton. create_all uses the model's DDL hook.
    if db.session.get_bind().dialect.name == "sqlite":
        db.session.execute(
            update(OfflineState).where(OfflineState.id == 1).values(id=OfflineState.id)
        )
    return db.session.execute(
        select(OfflineState)
        .where(OfflineState.id == 1)
        .with_for_update()
        .execution_options(populate_existing=True)
    ).scalar_one()


def allocate_id(kind):
    state = lock_state()
    model, column = (
        (UserNote, "last_note_id") if kind == "note" else (UserNoteCategory, "last_folder_id")
    )
    # Also accommodate rows inserted by maintenance tools and old fixtures.
    value = max(getattr(state, column), db.session.scalar(select(func.max(model.id))) or 0) + 1
    setattr(state, column, value)
    return value


def reserve(vault, amount):
    state = lock_state()
    vault_limit = current_app.config["OFFLINE_VAULT_BYTES"]
    total_limit = current_app.config["OFFLINE_TOTAL_BYTES"]
    if amount > 0 and (
        vault.retained_bytes + amount > vault_limit or state.retained_bytes + amount > total_limit
    ):
        raise RetentionFull()
    if amount > 0 and (
        vault.retained_bytes < vault_limit * 0.8 <= vault.retained_bytes + amount
        or state.retained_bytes < total_limit * 0.8 <= state.retained_bytes + amount
    ):
        current_app.logger.warning("Offline retained-data usage reached 80% of a configured limit")
    vault.retained_bytes += amount
    state.retained_bytes += amount


def capability_enabled(name, vault):
    if vault is None or not current_app.config[name]:
        return False
    allowlist = current_app.config["OFFLINE_VAULT_ALLOWLIST"]
    return not allowlist or vault.uuid in allowlist


def enrollment_capacity(vault):
    state = lock_state()
    return (
        vault.retained_bytes + ENROLLMENT_BYTES <= current_app.config["OFFLINE_VAULT_BYTES"] * 0.8
        and state.retained_bytes + ENROLLMENT_BYTES
        <= current_app.config["OFFLINE_TOTAL_BYTES"] * 0.8
    )


def record_change(vault, kind, object_id, *, deleted=False, verified=False, note_uuid=None):
    head = db.session.get(OfflineHead, (vault.user_id, kind, object_id), populate_existing=True)
    reserve(vault, CHANGE_BYTES + (HEAD_BYTES if head is None else 0))
    vault.sequence += 1
    if head is None:
        head = OfflineHead(
            user_id=vault.user_id,
            kind=kind,
            object_id=object_id,
            uuid=(note_uuid or str(uuid4())) if kind == "note" else None,
        )
        db.session.add(head)
    head.revision = vault.sequence
    head.deleted = deleted
    head.verified = verified
    db.session.add(
        OfflineChange(
            user_id=vault.user_id,
            revision=head.revision,
            kind=kind,
            object_id=object_id,
            deleted=deleted,
        )
    )
    return head


def ciphertext(value, *, properties=False):
    if value in (None, "") or (properties and value in ({}, "{}")):
        return True
    if not isinstance(value, str):
        return False
    try:
        # Legacy envelopes are a version byte, 12-byte IV, ciphertext, and a 16-byte tag.
        raw = base64.b64decode(value, validate=True)
        return len(raw) >= 29 and raw[0] == 1 and base64.b64encode(raw).decode() == value
    except (ValueError, binascii.Error):
        return False


def note_record(note, head):
    folder = (
        UserNoteCategory.query.filter_by(
            id=note.category_id,
            user_id=note.userid,
        )
        .populate_existing()
        .first()
        if note.category_id is not None
        else None
    )
    folder_head = (
        db.session.get(OfflineHead, (note.userid, "folder", folder.id)) if folder else None
    )
    return {
        "id": note.id,
        "uuid": head.uuid,
        "revision": head.revision,
        **{field: getattr(note, field) for field in NOTE_FIELDS},
        "missing_destination": folder is None,
        "folder_name": folder.name if folder else None,
        "folder_verified": bool(folder_head and folder_head.verified),
    }


def history_cipher():
    try:
        raw = bytes.fromhex(current_app.config["OFFLINE_HISTORY_KEY"] or "")
        if len(raw) == 32:
            return AESGCM(raw)
    except ValueError:
        pass
    raise HistoryUnavailable()


def _history_aad(vault, note_uuid, revision, eligible):
    return canonical([vault.uuid, note_uuid, revision, eligible]).encode()


def capture_history(vault, note, *, force=False):
    if not (vault.retain_history or force):
        return
    head = db.session.get(OfflineHead, (vault.user_id, "note", note.id), populate_existing=True)
    if head is None:
        head = record_change(vault, "note", note.id)
        db.session.flush()
    record = note_record(note, head)
    eligible = head.verified and (record["missing_destination"] or record["folder_verified"])
    retain_record(vault, head.uuid, head.revision, record, eligible)


def retain_record(vault, object_uuid, revision, record, eligible=False):
    nonce = os.urandom(12)
    envelope = nonce + history_cipher().encrypt(
        nonce,
        canonical(record).encode(),
        _history_aad(vault, object_uuid, revision, eligible),
    )
    reserve(vault, HISTORY_BYTES + len(envelope))
    db.session.add(
        OfflineHistory(
            user_id=vault.user_id,
            note_uuid=object_uuid,
            revision=revision,
            envelope=envelope,
            offline_eligible=eligible,
        )
    )


def open_history(vault, entry):
    return json.loads(
        history_cipher().decrypt(
            entry.envelope[:12],
            entry.envelope[12:],
            _history_aad(vault, entry.note_uuid, entry.revision, entry.offline_eligible),
        )
    )


def create_session(vault):
    db.session.execute(
        delete(OfflineSession).where(
            OfflineSession.user_id == vault.user_id,
            (OfflineSession.expires_at <= utcnow())
            | (OfflineSession.auth_generation != vault.auth_generation),
        )
    )
    sid = secrets.token_hex(32)
    db.session.add(
        OfflineSession(
            id=sid,
            user_id=vault.user_id,
            auth_generation=vault.auth_generation,
            expires_at=utcnow() + current_app.permanent_session_lifetime,
        )
    )
    return sid


def valid_session(vault):
    sid = session.get("offline_session")
    if not sid:
        return False
    row = db.session.get(OfflineSession, sid, populate_existing=True)
    return bool(
        row
        and row.user_id == vault.user_id
        and row.expires_at > utcnow()
        and row.auth_generation == vault.auth_generation
    )


def revoke_session(vault, sid):
    if sid:
        row = db.session.get(OfflineSession, sid, populate_existing=True)
        if row and row.user_id == vault.user_id:
            db.session.delete(row)
