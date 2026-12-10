"""Regressions for revision compatibility and the offline API protocol."""

import base64
import json
from datetime import datetime, timedelta
from uuid import uuid4

import pytest

from flasky import db
from flasky.models import User, UserNote
from flasky.offline_models import (
    OfflineHead,
    OfflineHistory,
    OfflineReceipt,
    OfflineSnapshot,
    Vault,
)
from flasky.services import offline_snapshots, revisions
from tests.e2ee_helpers import enc


@pytest.fixture
def offline(auth_client, app_context):
    app_context.config.update(
        OFFLINE_ENROLLMENT=True, OFFLINE_SYNC=True, OFFLINE_HISTORY_KEY="13" * 32
    )
    client, creds = auth_client
    caps = client.get("/api/offline/capability").json
    return client, creds, caps


def enroll(client, caps):
    device = str(uuid4())
    csrf = {"X-CSRFToken": caps["csrf_token"]}
    identity = {key: caps[key] for key in ("vault_id", "key_generation")}
    result = client.post(
        "/api/offline/enrollments", json={**identity, "enrollment_id": device}, headers=csrf
    )
    assert result.status_code == 200 and result.json == {"enrollment_id": device, "revoked": False}
    return identity, {**csrf, "X-Offline-Enrollment": device}


def note_fields(creds, **overrides):
    user = User.query.filter_by(username=creds["username"]).one()
    return (
        dict(
            title=enc(creds, "Title"),
            content=enc(creds, "Body"),
            properties=enc(creds, '{"due":"2026-01-01"}'),
            category_id=user.get_default_category().id,
            icon="file",
            icon_color="blue",
        )
        | overrides
    )


def operation(identity, kind="create", **overrides):
    return {
        **identity,
        "operation_id": str(uuid4()),
        "note_uuid": str(uuid4()),
        "kind": kind,
        "expected_revision": None,
        **overrides,
    }


def verify(client, identity, headers, kind, object_id):
    path = f"/api/offline-repair/records/{kind}/{object_id}"
    row = client.get(path).json
    assert (
        client.post(
            path, headers=headers, json={**identity, "revision": row["revision"]}
        ).status_code
        == 200
    )
    return row


def decode_pages(first, fetch):
    current = first
    decoded = bytearray()
    while True:
        decoded.extend(base64.b64decode(current["data"]))
        if current["final"]:
            break
        current = fetch(current["continuation"])
        assert current["snapshot_id"] == first["snapshot_id"]
        assert current["upper"] == first["upper"]
    return [json.loads(line) for line in decoded.splitlines()]


def test_retry_keeps_identity_conflict_receipt_and_tombstone(offline):
    client, creds, caps = offline
    identity, headers = enroll(client, caps)
    body = operation(identity, fields=note_fields(creds))
    endpoint = "/api/offline/operations"
    verify(client, identity, headers, "folder", body["fields"]["category_id"])
    create = client.post(endpoint, headers=headers, json=body)
    assert create.status_code == 201
    head = create.json["current"]
    assert client.post(endpoint, headers=headers, json=body).json == create.json
    assert UserNote.query.count() == 1
    assert (
        client.post(endpoint, headers=headers, json=body | {"fields": {}}).json["error"]
        == "operation_id_reused"
    )
    invalid = operation(
        identity, "update", note_uuid=body["note_uuid"], expected_revision=1, fields=body["fields"]
    )
    conflict = client.post(endpoint, json=invalid, headers=headers)
    assert conflict.status_code == 409 and conflict.json["current"] == head

    remove = operation(
        identity, "delete", note_uuid=body["note_uuid"], expected_revision=head["revision"]
    )
    deleted = client.post(endpoint, json=remove, headers=headers)
    assert deleted.status_code == 200 and deleted.json["current"]["deleted"]
    assert UserNote.query.count() == 0
    assert client.post(endpoint, json=invalid, headers=headers).json == conflict.json

    restore = operation(
        identity,
        "restore",
        note_uuid=body["note_uuid"],
        expected_revision=deleted.json["current"]["revision"],
        fields=body["fields"],
    )
    restored = client.post(endpoint, json=restore, headers=headers).json["current"]
    assert restored["id"] == head["id"]
    assert restored["revision"] > deleted.json["current"]["revision"] > head["revision"]
    assert OfflineReceipt.query.count() == 4
    history = client.get(
        f"/api/offline/history/{body['note_uuid']}?revision={head['revision']}", headers=headers
    )
    record = history.json["record"]
    assert {field: record[field] for field in revisions.NOTE_FIELDS} == body["fields"]
    assert OfflineHistory.query.one().envelope != revisions.canonical(record).encode()


def test_enrollment_and_session_revoke_have_independent_receipt_access(offline):
    client, creds, caps = offline
    identity, headers = enroll(client, caps)
    _, second_headers = enroll(client, caps)
    endpoint = "/api/offline/operations"
    body = operation(identity, fields=note_fields(creds))
    assert client.post(endpoint, headers=headers, json=body).status_code == 201
    response = client.delete(
        "/api/offline/enrollments/" + headers["X-Offline-Enrollment"],
        headers=headers,
        json=identity,
    )
    assert response.status_code == 204
    assert client.post(endpoint, headers=headers, json=body).status_code == 403
    receipt = "/api/offline/receipts/" + body["operation_id"]
    assert client.get(receipt, headers=second_headers).json["receipt"]["outcome"] == "committed"
    vault = Vault.query.one()
    vault.key_generation += 1
    db.session.commit()
    assert client.get(receipt, headers=second_headers).status_code == 200
    assert (
        client.post(endpoint, headers=second_headers, json=body).json["error"]
        == "key_generation_changed"
    )
    cookie = client.get_cookie("session")
    assert client.get("/logout").status_code == 302
    client.set_cookie("session", cookie.value)
    assert client.get(receipt, headers=second_headers).status_code == 401


def test_snapshot_is_exact_and_reassembles_records_bigger_than_page(offline, monkeypatch):
    client, creds, caps = offline
    monkeypatch.setattr(offline_snapshots, "PAGE_BYTES", 310)
    identity, headers = enroll(client, caps)
    fields = note_fields(creds, content=enc(creds, "a" * 1800))
    verify(client, identity, headers, "folder", fields["category_id"])
    path = "/api/offline/operations"
    body = operation(identity, fields=fields)
    created = client.post(path, json=body, headers=headers).json["current"]
    first = client.get("/api/offline/manifest", headers=headers).json
    updated = operation(
        identity,
        "update",
        note_uuid=body["note_uuid"],
        expected_revision=created["revision"],
        fields=fields | {"content": enc(creds, "new")},
    )
    assert client.post(path, json=updated, headers=headers).status_code == 200
    snapshot = first["snapshot_id"]
    manifest = decode_pages(
        first,
        lambda page: (
            client.get(
                f"/api/offline/manifest?snapshot_id={snapshot}&page={page}", headers=headers
            ).json
        ),
    )
    records = decode_pages(
        client.get(f"/api/offline/snapshots/{snapshot}", headers=headers).json,
        lambda page: (
            client.get(f"/api/offline/snapshots/{snapshot}?page={page}", headers=headers).json
        ),
    )
    assert records[-1]["revision"] == created["revision"]
    assert records[-1]["fields"]["content"] == fields["content"]
    assert [entry["revision"] for entry in manifest] == [entry["revision"] for entry in records]
    assert (
        client.post(f"/api/offline/snapshots/{snapshot}/complete", headers=headers).status_code
        == 204
    )
    assert client.get(f"/api/offline/snapshots/{snapshot}", headers=headers).status_code == 410


def test_repair_keeps_original_and_never_admits_unverified_data(offline):
    client, creds, caps = offline
    fields = note_fields(creds, title="legacy-plaintext-here")
    data = {
        "noteId": 0,
        "title": fields["title"],
        "content": fields["content"],
        "category": fields["category_id"],
        "properties": fields["properties"],
    }
    note_id = client.post("/api/save_note", json=data).json["note"]["id"]
    identity, headers = enroll(client, caps)
    path = f"/api/offline-repair/records/note/{note_id}"
    review = client.get(path).json
    original = review["revision"]
    assert review["fields"]["title"] == "legacy-plaintext-here"
    assert (
        client.post(path, json={**identity, "revision": original}, headers=headers).status_code
        == 422
    )
    first = client.get("/api/offline/manifest", headers=headers).json
    snapshot = first["snapshot_id"]
    records = decode_pages(
        client.get(f"/api/offline/snapshots/{snapshot}", headers=headers).json,
        lambda page: (
            client.get(f"/api/offline/snapshots/{snapshot}?page={page}", headers=headers).json
        ),
    )
    assert all(record["fields"] is None and record["blocked"] for record in records)
    assert "legacy-plaintext-here" not in json.dumps(records)
    new_title = enc(creds, "legacy-plaintext-here")
    fixed = client.post(
        path,
        headers=headers,
        json={
            **identity,
            "revision": original,
            "confirmed": True,
            "fields": {
                "title": new_title,
                "content": fields["content"],
                "properties": fields["properties"],
            },
        },
    )
    assert fixed.status_code == 200 and fixed.json["revision"] > original
    assert (
        client.post(path, headers=headers, json={**identity, "revision": original}).status_code
        == 409
    )
    history = client.get(f"/api/offline/history/{review['uuid']}", headers=headers)
    assert history.json["revisions"] == []
    raw = client.get(f"/api/offline-repair/originals/note/{note_id}?revision={original}")
    assert raw.json["record"]["title"] == "legacy-plaintext-here"
    assert raw.headers["Cache-Control"] == "no-store"


def test_full_capacity_rolls_back_legacy_and_offline_mutations(offline, app_context):
    client, creds, caps = offline
    identity, headers = enroll(client, caps)
    fields = note_fields(creds)
    body = operation(identity, fields=fields)
    path = "/api/offline/operations"
    created = client.post(path, headers=headers, json=body).json["current"]
    head = OfflineHead.query.filter_by(kind="note").one()
    current_limit = app_context.config["OFFLINE_VAULT_BYTES"]
    app_context.config["OFFLINE_VAULT_BYTES"] = Vault.query.one().retained_bytes
    save = client.post(
        "/api/save_note", json={"noteId": created["id"], "content": enc(creds, "new")}
    )
    assert save.status_code == 503
    delete = operation(
        identity, "delete", note_uuid=body["note_uuid"], expected_revision=created["revision"]
    )
    assert client.post(path, headers=headers, json=delete).status_code == 503
    assert UserNote.query.one().content == fields["content"]
    assert head.revision == created["revision"] and OfflineHistory.query.count() == 0
    assert OfflineReceipt.query.count() == 1
    app_context.config["OFFLINE_VAULT_BYTES"] = current_limit
    assert client.post(path, headers=headers, json=delete).status_code == 200
    assert client.post(path, headers=headers, json=delete).status_code == 200
    assert OfflineHistory.query.count() == 1 and OfflineReceipt.query.count() == 2


def test_public_shell_and_offline_errors_have_safe_cache_headers(offline):
    client, _, caps = offline
    for path in ("/offline/editor", "/offline/recovery", "/offline/sw.js", "/static/js/crypto.js"):
        response = client.get(path)
        assert response.status_code == 200 and not response.headers.getlist("Set-Cookie")
        assert "default-src" in response.headers["Content-Security-Policy"]
    response = client.post("/api/offline/enrollments", json={"csrf_token": caps["csrf_token"]})
    assert response.status_code == 403 and response.headers["Cache-Control"] == "no-store"
    assert client.get("/api/offline/unknown").headers["Cache-Control"] == "no-store"


def test_folder_ids_and_note_ids_are_never_reused(offline):
    client, creds, caps = offline
    old_folder = client.post("/api/add_category", json={"categoryName": enc(creds, "Old")}).json[
        "category"
    ]
    deleted = client.post("/api/delete_category", json={"categoryId": old_folder})
    assert deleted.status_code == 200 and deleted.json["success"]
    new_folder = client.post("/api/add_category", json={"categoryName": enc(creds, "New")}).json[
        "category"
    ]
    assert new_folder > old_folder
    identity, headers = enroll(client, caps)
    path = "/api/offline/operations"
    first = operation(identity, fields=note_fields(creds))
    created = client.post(path, headers=headers, json=first).json["current"]
    delete = operation(
        identity, "delete", note_uuid=first["note_uuid"], expected_revision=created["revision"]
    )
    assert client.post(path, headers=headers, json=delete).status_code == 200
    assert (
        client.post(path, headers=headers, json=operation(identity, fields=first["fields"])).json[
            "current"
        ]["id"]
        > created["id"]
    )
    rejected = operation(identity, fields=first["fields"] | {"category_id": old_folder})
    assert client.post(path, headers=headers, json=rejected).json["error"] == "destination_missing"


def test_snapshot_slots_expire_and_oversize_releases_slot(offline, app_context):
    client, creds, caps = offline
    identity, headers = enroll(client, caps)
    _, new_headers = enroll(client, caps)
    app_context.config["OFFLINE_SNAPSHOTS_PER_VAULT"] = 1
    first = client.get("/api/offline/manifest", headers=headers)
    assert first.status_code == 200
    assert client.get("/api/offline/manifest", headers=new_headers).status_code == 429
    OfflineSnapshot.query.one().expires_at = datetime.utcnow() - timedelta(seconds=1)
    db.session.commit()
    assert client.get("/api/offline/manifest", headers=new_headers).status_code == 200
    assert (
        client.get(
            "/api/offline/snapshots/" + first.json["snapshot_id"], headers=headers
        ).status_code
        == 410
    )
    new_snapshot = OfflineSnapshot.query.one().id
    assert (
        client.post(
            f"/api/offline/snapshots/{new_snapshot}/complete", headers=new_headers
        ).status_code
        == 204
    )
    fields = note_fields(creds, content=enc(creds, "a" * 8000))
    assert (
        client.post(
            "/api/offline/operations", headers=headers, json=operation(identity, fields=fields)
        ).status_code
        == 201
    )
    app_context.config["OFFLINE_SNAPSHOT_BYTES"] = 3000
    assert client.get("/api/offline/manifest", headers=headers).status_code == 413
    assert OfflineSnapshot.query.count() == 0


def test_review_with_local_delete_copies_server_and_tombstones_original(offline):
    client, creds, caps = offline
    identity, headers = enroll(client, caps)
    fields = note_fields(creds)
    verify(client, identity, headers, "folder", fields["category_id"])
    path = "/api/offline/operations"
    body = operation(identity, fields=fields)
    original = client.post(path, headers=headers, json=body).json["current"]
    new_title = enc(creds, "Server edit")
    update = operation(
        identity,
        "update",
        note_uuid=body["note_uuid"],
        expected_revision=original["revision"],
        fields=fields | {"title": new_title},
    )
    server = client.post(path, headers=headers, json=update).json["current"]
    stale = operation(
        identity, "keep_server", note_uuid=body["note_uuid"], expected_revision=original["revision"]
    )
    assert client.post(path, headers=headers, json=stale).json["current"] == server
    review = operation(
        identity,
        "save_both",
        note_uuid=body["note_uuid"],
        copy_uuid=str(uuid4()),
        expected_revision=server["revision"],
        delete_local=True,
    )
    result = client.post(path, headers=headers, json=review)
    assert result.status_code == 200 and result.json["current"]["deleted"]
    assert client.post(path, headers=headers, json=review).json == result.json
    copy = UserNote.query.one()
    assert copy.id == result.json["copy"]["id"] != original["id"]
    assert (
        copy.title == new_title
        and copy.content == fields["content"]
        and copy.icon == fields["icon"]
    )
    full = client.get("/api/offline/manifest", headers=headers).json
    snapshot = full["snapshot_id"]
    manifest = decode_pages(
        full,
        lambda page: (
            client.get(
                f"/api/offline/manifest?snapshot_id={snapshot}&page={page}", headers=headers
            ).json
        ),
    )
    assert [row["id"] for row in manifest if row["kind"] == "note" and row["deleted"]] == [
        original["id"]
    ]
