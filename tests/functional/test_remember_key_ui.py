"""UI presence tests for the optional "remember decryption key on this device"
feature. The key-handling itself is pure client-side crypto (Web Crypto +
localStorage), so here we verify the rendered pages expose the checkbox and
settings controls, and that crypto.js ships the persistence API the views call.
"""

from tests.e2ee_helpers import make_e2ee_user


def test_login_page_has_remember_checkbox(client):
    resp = client.get("/login")
    assert resp.status_code == 200
    assert b'id="login-remember"' in resp.data
    assert b"Remember decryption key on this device" in resp.data


def test_unlock_pages_have_remember_checkbox(client):
    creds = make_e2ee_user(client, "rememberui")

    # Standalone unlock page
    resp = client.get("/unlock")
    assert resp.status_code == 200
    assert b'id="unlock-remember"' in resp.data
    assert creds["wrapped_sym"]

    # SPA fragment variant
    frag = client.get("/unlock?_fragment=1")
    assert frag.status_code == 200
    assert b'id="unlock-remember"' in frag.data


def test_settings_has_remember_key_controls(client):
    make_e2ee_user(client, "remembersettings")
    # Settings content is served as an SPA fragment (the full page is the shell)
    resp = client.get("/settings?_fragment=1")
    assert resp.status_code == 200
    for marker in (
        b"id=\"remember-key-badge\"",
        b'id="remember-key-btn"',
        b'id="clear-remember-key-btn"',
        b"Clear Stored Key",
    ):
        assert marker in resp.data, marker


def test_crypto_js_ships_persistence_api():
    js = open("static/js/crypto.js", encoding="utf-8").read()
    # New API functions are defined and exported
    for fn in (
        "persistSymmetricKey",
        "isSymmetricKeyPersisted",
        "clearPersistedSymmetricKey",
    ):
        assert "function " + fn in js
        assert fn + ":" in js
    # loadSymmetricKey falls back to the persisted copy when session is empty
    assert "localStorage.getItem(PERSISTED_KEY_NAME)" in js
    # Storing is opt-in via the persist argument
    assert "if (persist) {" in js
    # Clearing deletes the entry entirely (removeItem, no leftover value)
    assert "localStorage.removeItem(PERSISTED_KEY_NAME)" in js
    # Clearing must not touch the per-tab session copy
    clear_body = js.split("function clearPersistedSymmetricKey")[1].split("}")[0]
    assert "sessionStorage" not in clear_body
