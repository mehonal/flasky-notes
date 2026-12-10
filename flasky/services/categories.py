"""Category CRUD service. With mandatory E2EE, category names are opaque
ciphertext — the server cannot look them up by name or compute child path
prefixes. Rename/move operations receive pre-computed encrypted names for the
affected categories from the client.
"""
from flasky import db
from flasky.models import UserNoteCategory, UserNote
from flasky.services import notes, revisions


class CategoryNotFound(LookupError):
    pass


def get_or_create_default_category(user):
    """Return the user's default category, creating an empty one if the user
    has none. Used as the fallback when note/category operations receive no
    explicit category. Resolution mirrors User.get_default_category: the
    configured `default_category_id` if still valid, else first-by-id.
    """
    cat = user.get_default_category()
    if cat is None:
        cat = create_category(user, "", commit=False)
    return cat


# Back-compat alias; new code should call get_or_create_default_category.
get_or_create_main_category = get_or_create_default_category


def _get_category(user, category_id):
    cat = UserNoteCategory.query.filter_by(id=category_id, user_id=user.id).populate_existing().first()
    if cat is None:
        raise CategoryNotFound(category_id)
    return cat


def create_category(user, name, *, commit=True, vault=None):
    vault = vault if vault is not None else revisions.lock_vault(user)
    cat = UserNoteCategory(id=revisions.allocate_id("folder"), user_id=user.id, name=name)
    db.session.add(cat)
    revisions.record_change(vault, "folder", cat.id)
    if commit:
        db.session.commit()
    else:
        db.session.flush()
    return cat


def rename_category(user, category_id, renames):
    vault = revisions.lock_vault(user)
    _get_category(user, category_id)
    if not renames:
        raise ValueError("renames is required (encrypted folder names)")
    for rename in renames:
        cat = UserNoteCategory.query.filter_by(id=rename["id"], user_id=user.id).first()
        if cat:
            cat.name = rename["name"]
            revisions.record_change(vault, "folder", cat.id)
    db.session.commit()


move_category = rename_category


def delete_category(user, category_id):
    vault = revisions.lock_vault(user)
    cat = _get_category(user, category_id)
    default = get_or_create_default_category(user)
    if cat.id == default.id:
        raise ValueError("Cannot delete your default folder")
    for note in UserNote.query.filter_by(userid=user.id, category_id=category_id):
        notes.update_note(user, note.id, category=default.id, commit=False, vault=vault)
    revisions.record_change(vault, "folder", cat.id, deleted=True)
    db.session.delete(cat)
    db.session.commit()


def _update_metadata(user, category_id, **fields):
    vault = revisions.lock_vault(user)
    cat = _get_category(user, category_id)
    for field, value in fields.items():
        setattr(cat, field, value)
    head = db.session.get(revisions.OfflineHead, (user.id, "folder", cat.id))
    revisions.record_change(vault, "folder", cat.id, verified=bool(head and head.verified))
    db.session.commit()
    return cat


def set_category_icon(user, category_id, icon, icon_color):
    return _update_metadata(user, category_id, icon=icon, icon_color=icon_color)


def set_default_note_icon(user, category_id, icon, icon_color):
    return _update_metadata(user, category_id, default_note_icon=icon, default_note_icon_color=icon_color)


def set_folder_template(user, category_id, template_id):
    return _update_metadata(user, category_id, default_template_id=template_id)


def sidebar_tree_data(user):
    categories = [
        {
            "id": cat.id,
            "name": cat.name,
            "icon": cat.icon,
            "icon_color": cat.icon_color,
            "default_note_icon": cat.default_note_icon,
            "default_note_icon_color": cat.default_note_icon_color,
        }
        for cat in sorted(user.categories, key=lambda c: c.id)
    ]
    notes = [
        {
            "id": n.id,
            "title": n.title,
            "category_id": n.category_id,
            "icon": n.icon,
            "icon_color": n.icon_color,
            "date_last_changed": n.date_last_changed.isoformat()
            if n.date_last_changed
            else None,
        }
        for n in UserNote.query.filter_by(userid=user.id)
        .order_by(UserNote.date_last_changed.desc())
        .all()
    ]
    return categories, notes


def note_map(user):
    from flasky.models import Attachment

    notes = UserNote.query.filter_by(userid=user.id).all()
    attachments = Attachment.query.filter_by(user_id=user.id).all()
    return (
        [{"id": n.id, "title": n.title} for n in notes],
        [{"id": a.id, "filename": a.filename} for a in attachments],
    )