"""Exercise migrations and ordering with independent file-backed DB connections."""

from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest
from flask import request
from flask_migrate import upgrade
from sqlalchemy import MetaData, Table, insert, select

from flasky import create_app, db
from flasky.models import UserNote
from flasky.offline_models import OfflineReceipt
from flasky.services import revisions
from tests.e2ee_helpers import make_e2ee_user
from tests.functional.test_offline import enroll, note_fields, operation


def _app(monkeypatch, path):
    monkeypatch.setenv("DATABASE_URI", f"sqlite:///{path}")
    monkeypatch.setenv("SECRET_KEY", "file-test-secret")
    app = create_app()
    app.config.update(
        TESTING=True, OFFLINE_ENROLLMENT=True, OFFLINE_SYNC=True, OFFLINE_HISTORY_KEY="13" * 32
    )
    return app


@pytest.mark.parametrize("revoke_first", [True, False])
def test_revocation_and_upload_are_serialized(tmp_path, monkeypatch, revoke_first):
    app = _app(monkeypatch, tmp_path / "offline-race.db")
    paused = Event()
    resume = Event()

    def hold():
        paused.set()
        assert resume.wait(10)

    @app.after_request
    def delay_response(response):
        if not revoke_first and request.headers.get("X-Test-Delay"):
            assert response.status_code == 201
            hold()
        return response

    original_lock = revisions.lock_vault

    def before_lock(user):
        if revoke_first and request.headers.get("X-Test-Delay"):
            hold()
        return original_lock(user)

    with app.app_context():
        upgrade()
    device = app.test_client()
    creds = make_e2ee_user(device, "racedevice")
    caps = device.get("/api/offline/capability").json
    identity, headers = enroll(device, caps)
    _, second_headers = enroll(device, caps)
    with app.app_context():
        body = operation(identity, fields=note_fields(creds))
    upload = app.test_client()
    upload.set_cookie("session", device.get_cookie("session").value)
    monkeypatch.setattr(revisions, "lock_vault", before_lock)
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(
            upload.post,
            "/api/offline/operations",
            json=body,
            headers={**headers, "X-Test-Delay": "1"},
        )
        try:
            assert paused.wait(10)
            endpoint = "/api/offline/enrollments/" + headers["X-Offline-Enrollment"]
            assert device.delete(endpoint, headers=headers, json=identity).status_code == 204
        finally:
            resume.set()
        response = future.result(timeout=10)
    with app.app_context():
        assert UserNote.query.count() == int(not revoke_first)
        assert OfflineReceipt.query.count() == int(not revoke_first)
    assert response.status_code == (403 if revoke_first else 201)
    receipt = device.get("/api/offline/receipts/" + body["operation_id"], headers=second_headers)
    assert receipt.status_code == (404 if revoke_first else 200)


def test_populated_v3_migration_preserves_ciphertext_and_dangling_folders(tmp_path, monkeypatch):
    app = _app(monkeypatch, tmp_path / "offline-populated.db")
    with app.app_context():
        upgrade(revision="e55032a5455c")
        metadata = MetaData()
        tables = {
            name: Table(name, metadata, autoload_with=db.engine)
            for name in ("user", "user_note", "user_note_category", "user_settings")
        }
        stamp = revisions.utcnow()
        with db.engine.begin() as conn:
            conn.execute(insert(tables["user_settings"]), [{"id": 42}, {"id": 43}])
            conn.execute(
                insert(tables["user"]),
                [
                    {
                        "id": 42,
                        "settingsid": 42,
                        "username": "demo",
                        "key_salt": "salt",
                        "encrypted_symmetric_key": "safe-wrap",
                    },
                    {
                        "id": 43,
                        "settingsid": 43,
                        "username": "other",
                        "key_salt": "different",
                        "encrypted_symmetric_key": "other-wrap",
                    },
                ],
            )
            conn.execute(
                insert(tables["user_note_category"]),
                [
                    {"id": 8, "user_id": 42, "name": "encrypted-name"},
                    {"id": 9, "user_id": 43, "name": "foreign-folder"},
                ],
            )
            conn.execute(
                insert(tables["user_note"]),
                [
                    {
                        "id": 71,
                        "userid": 42,
                        "category_id": 9,
                        "title": "ciphertext-title",
                        "content": "ciphertext-body",
                        "properties": "{}",
                        "previous_content": "previous",
                        "icon": "file",
                        "icon_color": None,
                        "date_added": stamp,
                        "date_last_changed": stamp,
                    },
                    {
                        "id": 72,
                        "userid": 42,
                        "category_id": 50,
                        "title": "legacy data",
                        "content": None,
                        "properties": None,
                        "previous_content": None,
                        "icon": None,
                        "icon_color": None,
                        "date_added": stamp,
                        "date_last_changed": stamp,
                    },
                ],
            )
            before = {
                name: conn.execute(select(table).order_by(table.c.id)).all()
                for name, table in tables.items()
            }
        upgrade()
        with db.engine.begin() as conn:
            for name, table in tables.items():
                assert conn.execute(select(table).order_by(table.c.id)).all() == before[name]
        from flasky.models import User
        from flasky.offline_models import OfflineHead, OfflineState
        from flasky.services import categories

        original_head = db.session.get(OfflineHead, (42, "note", 71))
        assert original_head.uuid and original_head.revision > 0 and not original_head.verified
        assert (
            revisions.note_record(db.session.get(UserNote, 71), original_head)["folder_name"]
            is None
        )
        assert db.session.get(OfflineState, 1).last_note_id == 72
        assert categories.create_category(db.session.get(User, 42), "name").id > 50
        foreign_owner = db.session.get(User, 43)
        categories.create_category(foreign_owner, "replacement")
        from flasky.ui_settings import set_setting

        set_setting(foreign_owner, "default_category_id", foreign_owner.categories[-1].id)
        db.session.commit()
        categories.delete_category(foreign_owner, 9)
        assert db.session.get(UserNote, 71).category_id == 9
        assert db.session.get(OfflineHead, (42, "note", 71)).revision == original_head.revision
