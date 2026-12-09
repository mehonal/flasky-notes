"""Note CRUD service. Owns create/update/delete/revert logic for notes."""

from flasky import db
from flasky.models import UserNote, UserNoteCategory
from flasky.services import revisions


class NoteNotFound(LookupError):
    pass


class NotOwner(Exception):
    def __init__(self, note_id):
        super().__init__(f"User does not own note {note_id}")
        self.note_id = note_id


def get_owned_note(user, note_id):
    note = UserNote.query.filter_by(id=note_id).populate_existing().first()
    if note is None:
        raise NoteNotFound(note_id)
    if note.user != user:
        raise NotOwner(note_id)
    return note


def resolve_default_category(user):
    """Return the category id to use when no explicit category is given.

    Honors the user's `default_category_id` UI setting if it points at an
    existing category the user still owns; otherwise falls back to the
    user's first category (creating one if none exists). Centralised so
    the editor, external API, and sync API all honour the same default.
    """
    from flasky.ui_settings import get_setting
    from flasky.services.categories import get_or_create_default_category

    cat_id = get_setting(user, "default_category_id")
    if cat_id and UserNoteCategory.query.filter_by(
        id=cat_id, user_id=user.id
    ).first():
        return cat_id
    return get_or_create_default_category(user).id


def _owned_category(user, value):
    try:
        category_id = int(value)
    except (ValueError, TypeError):
        raise ValueError("Invalid category id") from None
    if not UserNoteCategory.query.filter_by(id=category_id, user_id=user.id).first():
        raise ValueError("Folder not found.")
    return category_id


def create_note(user, title, content, category, properties=None, icon=None, icon_color=None,
                *, commit=True, vault=None, note_uuid=None, restore_id=None, verified=False):
    vault = vault if vault is not None else revisions.lock_vault(user)
    category_id = (resolve_default_category(user) if category in (None, "")
                   else _owned_category(user, category))
    now = revisions.utcnow()
    note = UserNote(
        id=restore_id if restore_id is not None else revisions.allocate_id("note"),
        userid=user.id, title=title, content=content, category_id=category_id,
        date_added=now, date_last_changed=now, properties=properties,
        icon=icon, icon_color=icon_color if icon is not None or verified else None,
    )
    db.session.add(note)
    revisions.record_change(vault, "note", note.id, note_uuid=note_uuid, verified=verified)
    if commit:
        db.session.commit()
    else:
        db.session.flush()
    return note


def update_note(user, note_id, title=None, content=None, category=None,
                properties=None, icon=None, icon_color=None, commit=True, *,
                vault=None, replacement=None, verified=False, force_history=False,
                clear_icon=False, preserve_destination=False):
    vault = vault if vault is not None else revisions.lock_vault(user)
    note = get_owned_note(user, note_id)
    if replacement is not None:
        category = (note.category_id if preserve_destination
                    else _owned_category(user, replacement["category_id"]))
    elif category is not None:
        try:
            int(category)
        except (ValueError, TypeError):
            category = None  # Legacy endpoint ignored malformed optional values.
        if category is not None:
            category = _owned_category(user, category)
    revisions.capture_history(vault, note, force=force_history)
    if replacement is not None:
        note.previous_content = note.content
        for field in revisions.NOTE_FIELDS:
            setattr(note, field, replacement[field])
        note.category_id = category
        note.date_last_changed = revisions.utcnow()
    else:
        if title is not None:
            note.title = title
            note.date_last_changed = revisions.utcnow()
        if content is not None:
            note.previous_content = note.content
            note.content = content
            note.date_last_changed = revisions.utcnow()
        if category is not None:
            note.category_id = category
        if properties is not None:
            note.properties = properties
        if icon is not None or clear_icon:
            note.icon = icon
            note.icon_color = icon_color
    revisions.record_change(vault, "note", note.id, verified=verified)
    if commit:
        db.session.commit()
    else:
        db.session.flush()
    return note


def delete_note(user, note_id, *, commit=True, vault=None):
    vault = vault if vault is not None else revisions.lock_vault(user)
    note = UserNote.query.filter_by(id=note_id, userid=user.id).populate_existing().first()
    if not note:
        return False
    revisions.capture_history(vault, note)
    revisions.record_change(vault, "note", note.id, deleted=True)
    db.session.delete(note)
    if commit:
        db.session.commit()
    else:
        db.session.flush()
    return True


def revert_note(user, note_id):
    vault = revisions.lock_vault(user)
    note = get_owned_note(user, note_id)
    if note.previous_content is None:
        return None
    return update_note(user, note_id, content=note.previous_content, vault=vault)


def list_notes(user, page=None, per_page=5):
    q = (
        UserNote.query.filter_by(userid=user.id)
        .order_by(UserNote.date_last_changed.desc())
    )
    if page is not None:
        return q.paginate(page=page, per_page=per_page).items
    return q.all()


def set_note_icon(user, note_id, icon, icon_color):
    """Set or clear the icon on a note. Pass icon=None to clear."""
    return update_note(user, note_id, icon=icon, icon_color=icon_color if icon is not None or verified else None, clear_icon=True)
