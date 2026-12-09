"""Bounded, paged copies of a vault's revision heads."""

import base64
from datetime import timedelta
from uuid import uuid4

from flask import current_app
from sqlalchemy import delete, func, select
from sqlalchemy.orm import raiseload

from flasky import db
from flasky.models import UserNote, UserNoteCategory
from flasky.offline_models import OfflineHead, OfflineSnapshot, OfflineSnapshotPage
from flasky.services import revisions

# Base64 adds 4/3 overhead. Leave space for the JSON response metadata.
PAGE_BYTES = 720 * 1024
LIFETIME = timedelta(minutes=10)


class SnapshotCapacity(Exception):
    pass


class SnapshotTooLarge(Exception):
    pass


class SnapshotExpired(Exception):
    pass


def drop_snapshot(snapshot):
    db.session.execute(
        delete(OfflineSnapshotPage).where(OfflineSnapshotPage.snapshot_id == snapshot.id)
    )
    db.session.delete(snapshot)


def reclaim_expired(now):
    for snapshot in OfflineSnapshot.query.filter(OfflineSnapshot.expires_at <= now).all():
        drop_snapshot(snapshot)
    db.session.flush()


def reserve_snapshot(vault, enrollment, start):
    """Call under the vault lock and commit the slot before beginning the read."""
    revisions.lock_state()
    now = revisions.utcnow()
    reclaim_expired(now)
    query = OfflineSnapshot.query.filter_by(user_id=vault.user_id)
    existing = query.filter_by(enrollment_id=enrollment.id).first()
    if existing is not None and existing.start == start and not existing.building:
        return existing
    cfg = current_app.config
    if (
        query.filter_by(enrollment_id=enrollment.id).count()
        >= cfg["OFFLINE_SNAPSHOTS_PER_ENROLLMENT"]
        or query.count() >= cfg["OFFLINE_SNAPSHOTS_PER_VAULT"]
        or OfflineSnapshot.query.count() >= cfg["OFFLINE_SNAPSHOTS_TOTAL"]
    ):
        raise SnapshotCapacity()
    reserved = db.session.scalar(select(func.coalesce(func.sum(OfflineSnapshot.size), 0)))
    if reserved + cfg["OFFLINE_SNAPSHOT_BYTES"] > cfg["OFFLINE_SNAPSHOT_TOTAL_BYTES"]:
        raise SnapshotCapacity()
    snapshot = OfflineSnapshot(
        id=str(uuid4()),
        user_id=vault.user_id,
        enrollment_id=enrollment.id,
        start=start,
        expires_at=now + LIFETIME,
        size=cfg["OFFLINE_SNAPSHOT_BYTES"],
    )
    db.session.add(snapshot)
    db.session.flush()
    return snapshot


def head_metadata(head):
    return dict(
        kind=head.kind,
        id=head.object_id,
        uuid=head.uuid,
        revision=head.revision,
        deleted=head.deleted,
        blocked=not head.deleted and not head.verified,
    )


def raw_record(head):
    if head.kind == "note":
        note = (
            UserNote.query.options(raiseload(UserNote.category))
            .filter_by(id=head.object_id, userid=head.user_id)
            .populate_existing()
            .first()
        )
        if note is not None:
            return revisions.note_record(note, head)
    else:
        folder = (
            UserNoteCategory.query.filter_by(id=head.object_id, user_id=head.user_id)
            .populate_existing()
            .first()
        )
        if folder is not None:
            return dict(
                name=folder.name,
                icon=folder.icon,
                icon_color=folder.icon_color,
                default_note_icon=folder.default_note_icon,
                default_note_icon_color=folder.default_note_icon_color,
            )
    raise SnapshotExpired()


def structurally_encrypted(kind, record):
    if kind == "folder":
        return revisions.ciphertext(record["name"])
    return all(
        revisions.ciphertext(record[field], properties=field == "properties")
        for field in ("title", "content", "properties")
    )


class _Pages:
    def __init__(self, snapshot, direction):
        self.snapshot = snapshot
        self.direction = direction
        self.count = 0
        self.buffer = bytearray()

    def append(self, value):
        raw = (revisions.canonical(value) + "\n").encode("ascii")
        start = 0
        while start < len(raw):
            take = min(len(raw) - start, PAGE_BYTES - len(self.buffer))
            self.buffer.extend(raw[start : start + take])
            start += take
            if len(self.buffer) == PAGE_BYTES:
                self.flush()
        return len(raw)

    def flush(self):
        if not self.buffer and self.count:
            return
        number = self.count if self.direction == 1 else -1 - self.count
        db.session.add(
            OfflineSnapshotPage(
                snapshot_id=self.snapshot.id, number=number, data=bytes(self.buffer)
            )
        )
        db.session.flush()
        self.count += 1
        self.buffer.clear()


def build_snapshot(snapshot, vault):
    """Materialize exact revisions in a single database transaction."""
    snapshot.upper = vault.sequence
    query = OfflineHead.query.filter_by(user_id=vault.user_id).filter(
        OfflineHead.revision <= snapshot.upper
    )
    if snapshot.start is not None:
        query = query.filter(OfflineHead.revision > snapshot.start)
    manifest, records = _Pages(snapshot, -1), _Pages(snapshot, 1)
    size = 0
    last_revision = snapshot.start or 0
    while True:
        batch = (
            query.filter(OfflineHead.revision > last_revision)
            .order_by(OfflineHead.revision)
            .limit(100)
            .all()
        )
        if not batch:
            break
        for head in batch:
            entry = head_metadata(head)
            record = None
            if not (entry["deleted"] or entry["blocked"]):
                record = raw_record(head)
                if not structurally_encrypted(head.kind, record):
                    entry["blocked"], record = True, None
                elif head.kind == "note":
                    del record["folder_name"], record["folder_verified"]
            size += manifest.append(entry)
            size += records.append({**entry, "fields": record})
            overhead = (manifest.count + records.count + 2) * 512
            if ((size + 2) // 3) * 4 + overhead > snapshot.size:
                raise SnapshotTooLarge()
            if revisions.utcnow() >= snapshot.expires_at:
                raise SnapshotExpired()
            last_revision = head.revision
    manifest.flush()
    records.flush()
    snapshot.size = ((size + 2) // 3) * 4 + (manifest.count + records.count) * 512
    snapshot.building = False


def public_page(snapshot, index, *, manifest=False):
    if snapshot.building or snapshot.expires_at <= revisions.utcnow() or index < 0:
        raise SnapshotExpired()
    page = db.session.get(OfflineSnapshotPage, (snapshot.id, -1 - index if manifest else index))
    if page is None:
        raise SnapshotExpired()
    next_page = db.session.get(
        OfflineSnapshotPage, (snapshot.id, page.number + (-1 if manifest else 1))
    )
    return dict(
        snapshot_id=snapshot.id,
        start=snapshot.start,
        upper=snapshot.upper,
        page=index,
        continuation=index + 1 if next_page is not None else None,
        final=next_page is None,
        data=base64.b64encode(page.data).decode("ascii"),
    )
