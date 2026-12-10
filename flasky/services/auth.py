"""Auth service — user registration and password/recovery operations.

Owns the User + UserSettings row creation that the old User.__init__ did
implicitly. Routes call these functions; the User model itself has no
mutating methods.
"""
import os
import bcrypt
from flask import has_request_context, session
from werkzeug.exceptions import Unauthorized

from flasky import db
from flasky.models import User, UserSettings
from flasky.services import revisions


def create_user(username, auth_key, email, *, commit=True):
    """Create a new user row with a bcrypt-hashed auth_key and an empty
    UserSettings row. Returns the User (committed). Raises ValueError if the
    username or email is already taken.
    """
    if User.query.filter_by(username=username).first():
        raise ValueError("Username already taken.")
    if User.query.filter_by(email=email).first():
        raise ValueError("Email already in use.")

    hashed_pw = bcrypt.hashpw(auth_key.encode("utf-8"), bcrypt.gensalt())
    user = User(username=username, password=hashed_pw, email=email)
    db.session.add(user)
    db.session.flush()
    user.settings = UserSettings(id=user.id)
    if commit:
        db.session.commit()
    else:
        db.session.flush()
    return user


def register_e2ee_user(username, email, auth_key, encrypted_sym_key,
                       recovery_encrypted_key, recovery_key_hash, key_salt,
                       password_hint, encrypted_main_category):
    """Full E2EE registration: create the user, set key material, create the
    default (encrypted) category. Returns the User. Raises ValueError on
    validation failures.
    """
    if not encrypted_main_category:
        raise ValueError("Missing encrypted category name.")
    user = create_user(username, auth_key, email, commit=False)
    vault = revisions.lock_vault(user)
    user.encrypted_symmetric_key = encrypted_sym_key
    user.recovery_encrypted_key = recovery_encrypted_key
    user.recovery_key_hash = recovery_key_hash
    user.encryption_version = 1
    user.key_salt = key_salt or os.urandom(32).hex()
    user.password_hint = password_hint or ""

    from flasky.services.categories import create_category

    default_cat = create_category(user, encrypted_main_category, commit=False, vault=vault)
    # Make this initial category the user's default for new notes. With
    # mandatory E2EE the server can't create named categories on its own, so
    # the client-supplied initial category is the only one guaranteed to
    # exist; treating it as the default means the user's first folder is
    # where new notes land until they reconfigure it.
    from flasky.ui_settings import set_setting

    set_setting(user, "default_category_id", default_cat.id)
    db.session.commit()
    return user


def _authorized_vault(user):
    vault = revisions.lock_vault(user)
    if has_request_context() and session.get("offline_session") and not revisions.valid_session(vault):
        raise Unauthorized()
    return vault


def change_password(user, new_auth_key, new_encrypted_sym_key,
                    new_recovery_encrypted_key=None, new_recovery_key_hash=None,
                    new_key_salt=None):
    new_password = bcrypt.hashpw(new_auth_key.encode("utf-8"), bcrypt.gensalt())
    vault = _authorized_vault(user)
    vault.auth_generation += 1
    user.password = new_password
    user.encrypted_symmetric_key = new_encrypted_sym_key
    if new_recovery_encrypted_key:
        user.recovery_encrypted_key = new_recovery_encrypted_key
    if new_recovery_key_hash:
        user.recovery_key_hash = new_recovery_key_hash
    if new_key_salt:
        user.key_salt = new_key_salt
    db.session.commit()


def update_recovery_key(user, recovery_encrypted_key, recovery_key_hash=None):
    _authorized_vault(user)
    user.recovery_encrypted_key = recovery_encrypted_key
    if recovery_key_hash:
        user.recovery_key_hash = recovery_key_hash
    db.session.commit()


def recover_account(username, new_auth_key, new_encrypted_sym_key,
                    recovery_key_hash, new_recovery_encrypted_key=None,
                    new_recovery_key_hash=None, new_key_salt=None):
    """Verify possession of recovery key (via hash) and reset auth + key material."""
    import secrets

    user = User.query.filter_by(username=username).first()
    if not user:
        return None
    vault = revisions.lock_vault(user)
    expected = user.recovery_key_hash or ("0" * 64)
    if not secrets.compare_digest(expected, recovery_key_hash) or not user.recovery_key_hash:
        return None
    vault.auth_generation += 1
    user.password = bcrypt.hashpw(new_auth_key.encode("utf-8"), bcrypt.gensalt())
    user.encrypted_symmetric_key = new_encrypted_sym_key
    if new_recovery_encrypted_key:
        user.recovery_encrypted_key = new_recovery_encrypted_key
    if new_recovery_key_hash:
        user.recovery_key_hash = new_recovery_key_hash
    if new_key_salt:
        user.key_salt = new_key_salt
    db.session.commit()
    return user