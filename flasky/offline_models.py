"""Revocable authorization, identities, and retained state for offline sync."""

from flasky import db


class Vault(db.Model):
    __tablename__ = "offline_vault"
    user_id = db.Column(db.ForeignKey("user.id"), primary_key=True)
    uuid = db.Column(db.String(36), nullable=False, unique=True)
    sequence = db.Column(db.BigInteger, nullable=False, default=0)
    key_generation = db.Column(db.Integer, nullable=False, default=1)
    auth_generation = db.Column(db.Integer, nullable=False, default=1)
    retain_history = db.Column(db.Boolean, nullable=False, default=False)
    retained_bytes = db.Column(db.BigInteger, nullable=False, default=0)


class OfflineState(db.Model):
    __tablename__ = "offline_state"
    id = db.Column(db.Integer, primary_key=True)
    last_note_id = db.Column(db.Integer, nullable=False, default=0)
    last_folder_id = db.Column(db.Integer, nullable=False, default=0)
    retained_bytes = db.Column(db.BigInteger, nullable=False, default=0)


class OfflineHead(db.Model):
    __tablename__ = "offline_head"
    user_id = db.Column(db.ForeignKey("offline_vault.user_id"), primary_key=True)
    kind = db.Column(db.String(6), primary_key=True)
    object_id = db.Column(db.Integer, primary_key=True)
    uuid = db.Column(db.String(36))
    revision = db.Column(db.BigInteger, nullable=False)
    deleted = db.Column(db.Boolean, nullable=False, default=False)
    verified = db.Column(db.Boolean, nullable=False, default=False)
    __table_args__ = (
        db.UniqueConstraint("user_id", "uuid"),
        db.Index("ix_offline_head_changes", "user_id", "revision"),
    )


class OfflineChange(db.Model):
    __tablename__ = "offline_change"
    user_id = db.Column(db.ForeignKey("offline_vault.user_id"), primary_key=True)
    revision = db.Column(db.BigInteger, primary_key=True)
    kind = db.Column(db.String(6), nullable=False)
    object_id = db.Column(db.Integer, nullable=False)
    deleted = db.Column(db.Boolean, nullable=False)


class OfflineHistory(db.Model):
    __tablename__ = "offline_history"
    user_id = db.Column(db.ForeignKey("offline_vault.user_id"), primary_key=True)
    note_uuid = db.Column(db.String(36), primary_key=True)
    revision = db.Column(db.BigInteger, primary_key=True)
    envelope = db.Column(db.LargeBinary, nullable=False)
    offline_eligible = db.Column(db.Boolean, nullable=False)


class OfflineSession(db.Model):
    __tablename__ = "offline_session"
    id = db.Column(db.String(64), primary_key=True)
    user_id = db.Column(db.ForeignKey("offline_vault.user_id"), nullable=False, index=True)
    auth_generation = db.Column(db.Integer, nullable=False)
    expires_at = db.Column(db.DateTime, nullable=False)


class OfflineEnrollment(db.Model):
    __tablename__ = "offline_enrollment"
    user_id = db.Column(db.ForeignKey("offline_vault.user_id"), primary_key=True)
    id = db.Column(db.String(36), primary_key=True)
    revoked = db.Column(db.Boolean, nullable=False, default=False)


class OfflineReceipt(db.Model):
    __tablename__ = "offline_receipt"
    user_id = db.Column(db.ForeignKey("offline_vault.user_id"), primary_key=True)
    id = db.Column(db.String(36), primary_key=True)
    digest = db.Column(db.String(64), nullable=False)
    result = db.Column(db.Text, nullable=False)
    status = db.Column(db.Integer, nullable=False)


class OfflineSnapshot(db.Model):
    __tablename__ = "offline_snapshot"
    id = db.Column(db.String(36), primary_key=True)
    user_id = db.Column(db.ForeignKey("offline_vault.user_id"), nullable=False, index=True)
    enrollment_id = db.Column(db.String(36), nullable=False)
    expires_at = db.Column(db.DateTime, nullable=False, index=True)
    start = db.Column(db.BigInteger, nullable=True)
    upper = db.Column(db.BigInteger)
    size = db.Column(db.BigInteger, nullable=False, default=0)
    building = db.Column(db.Boolean, nullable=False, default=True)


class OfflineSnapshotPage(db.Model):
    __tablename__ = "offline_snapshot_page"
    snapshot_id = db.Column(db.ForeignKey("offline_snapshot.id"), primary_key=True)
    number = db.Column(db.Integer, primary_key=True)
    data = db.Column(db.LargeBinary, nullable=False)


@db.event.listens_for(OfflineState.__table__, "after_create")
def _seed_offline_state(table, connection, **kwargs):
    connection.execute(
        table.insert().values(id=1, last_note_id=0, last_folder_id=0, retained_bytes=0)
    )
