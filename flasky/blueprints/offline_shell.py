"""Public, cookie-free assets for the offline editor and recovery page."""

import hashlib
import json
from pathlib import Path

from flask import Blueprint, Response, current_app, g, request, send_from_directory
from flask.sessions import SecureCookieSessionInterface

from flasky import db
from flasky.offline_models import Vault
from flasky.services.revisions import capability_enabled
from flasky.utils import login_required_page

shell_bp = Blueprint("offline_shell", __name__)
ASSETS = {
    "/offline/editor": ("offline/editor.html", "text/html"),
    "/offline/recovery": ("offline/recovery.html", "text/html"),
    "/static/offline/editor.css": ("offline/editor.css", "text/css"),
    "/static/offline/store.js": ("offline/store.js", "text/javascript"),
    "/static/offline/sync.js": ("offline/sync.js", "text/javascript"),
    "/static/offline/editor.js": ("offline/editor.js", "text/javascript"),
    "/static/offline/recovery.js": ("offline/recovery.js", "text/javascript"),
    "/static/js/crypto.js": ("js/crypto.js", "text/javascript"),
    "/static/script/codemirror6.bundle.js": ("script/codemirror6.bundle.js", "text/javascript"),
    "/static/vendor/marked/marked.min.js": ("vendor/marked/marked.min.js", "text/javascript"),
    "/static/vendor/dompurify/purify.min.js": ("vendor/dompurify/purify.min.js", "text/javascript"),
}


def public_asset(path):
    return path in ASSETS or path == "/offline/sw.js"


class OfflineAssetSessions(SecureCookieSessionInterface):
    def save_session(self, app, session, response):
        if not public_asset(request.path):
            super().save_session(app, session, response)


def build_info():
    cached = current_app.extensions.get("offline_build")
    if cached is not None:
        return cached
    root = Path(current_app.static_folder)
    assets = {}
    for url, (filename, mime) in ASSETS.items():
        contents = (root / filename).read_bytes()
        assets[url] = {
            "type": mime,
            "sha256": hashlib.sha256(contents).hexdigest(),
            "bytes": len(contents),
        }
    worker = (root / "offline/worker.js").read_text()
    build = hashlib.sha256((json.dumps(assets, sort_keys=True) + worker).encode()).hexdigest()
    result = build, assets, worker
    current_app.extensions["offline_build"] = result
    return result


def _asset(url):
    filename, mime = ASSETS[url]
    response = send_from_directory(
        current_app.static_folder, filename, mimetype=mime, conditional=False
    )
    response.headers["X-Flasky-Offline-Build"] = build_info()[0]
    response.headers["Cache-Control"] = "public, max-age=0, must-revalidate"
    return response


@shell_bp.get("/offline/editor")
def editor():
    return _asset("/offline/editor")


@shell_bp.get("/offline/recovery")
def recovery():
    return _asset("/offline/recovery")


@shell_bp.get("/note/<uuid:note_uuid>")
@login_required_page
def uuid_note(note_uuid):
    return _asset("/offline/editor")


@shell_bp.get("/offline/sw.js")
def worker():
    build, assets, source = build_info()
    response = Response(
        f"const BUILD = {json.dumps(build)};\nconst ASSETS = {json.dumps(assets)};\n{source}",
        mimetype="text/javascript",
    )
    response.headers["Service-Worker-Allowed"] = "/"
    response.headers["Cache-Control"] = "no-cache"
    return response


def prepare_static(response):
    if (
        request.path.startswith("/static/")
        and request.path in ASSETS
        and response.status_code == 200
    ):
        response.headers["Content-Type"] = ASSETS[request.path][1]
        response.headers["X-Flasky-Offline-Build"] = build_info()[0]
    return response


@shell_bp.app_context_processor
def vault_metadata():
    user = g.get("user")
    vault = db.session.get(Vault, user.id) if user else None
    return {
        "offline_vault_id": vault.uuid if vault else "",
        "offline_offer": bool(
            vault and (capability_enabled("OFFLINE_ENROLLMENT", vault) or vault.retain_history)
        ),
    }
