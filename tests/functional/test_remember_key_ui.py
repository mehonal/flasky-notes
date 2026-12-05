"""UI presence tests for the optional "remember decryption key on this device"
feature. The key-handling itself is pure client-side crypto (Web Crypto +
IndexedDB), so here we verify the rendered pages expose the checkbox/PIN
controls, and that crypto.js ships the hardened persistence API the views call.
"""

from tests.e2ee_helpers import make_e2ee_user


def test_login_page_has_remember_checkbox(client):
    resp = client.get("/login")
    assert resp.status_code == 200
    assert b'id="login-remember"' in resp.data
    assert b"Remember decryption key on this device" in resp.data


def test_unlock_pages_have_remember_checkbox(client):
    make_e2ee_user(client, "rememberui")

    # Standalone unlock page
    resp = client.get("/unlock")
    assert resp.status_code == 200
    assert b'id="unlock-remember"' in resp.data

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
        b'id="remember-key-badge"',
        b'id="remember-key-btn"',
        b'id="clear-remember-key-btn"',
        b"Clear Stored Key",
    ):
        assert marker in resp.data, marker


def test_crypto_js_ships_hardened_persistence_api():
    js = open("static/js/crypto.js", encoding="utf-8").read()
    # New API functions are defined and exported
    for fn in (
        "persistSymmetricKey",
        "getPersistedKeyType",
        "isSymmetricKeyPersisted",
        "unlockWithPin",
        "clearPersistedSymmetricKey",
        "setSessionUsername",
        "sessionKeyIsExportable",
    ):
        assert "function " + fn in js
        assert fn + ":" in js
    # Persisted copy lives in IndexedDB, not localStorage (only the non-secret
    # last-username marker may use localStorage)
    assert "indexedDB.open" in js
    assert "localStorage.setItem(LEGACY_PERSIST_KEY" not in js
    # Without a PIN the stored key is a non-extractable CryptoKey handle
    assert "_importNonExtractable" in js
    assert "extractable" not in js.split("_importNonExtractable")[1].split("}")[0]
    # With a PIN the key is wrapped (PBKDF2 -> AES-GCM), only the blob is stored
    assert "_derivePinKek" in js
    assert "type: 'pin'" in js
    # An existing PIN record is never downgraded to plain by a pinless store
    assert "existing.type === 'pin'" in js
    # The record is bound to an account and never used for another one
    assert "_persistedOwnerMatches" in js
    # loadSymmetricKey falls back to the persisted copy when session is empty
    assert "record.type === 'plain'" in js
    # Clearing deletes the record entirely and must not touch the session copy
    clear_body = js.split("async function clearPersistedSymmetricKey")[1].split("}")[0]
    assert "store.delete(PERSIST_RECORD_ID)" in clear_body
    assert "sessionStorage" not in clear_body


def test_spa_unlock_pin_uses_dedicated_unlock_field():
    """Regression: the SPA 'Unlock with PIN' button must read the dedicated
    #unlock-pin-unlock input, not the hidden set-PIN field of the remember
    form (which is empty, making the button a silent no-op)."""
    view = open("static/js/views/unlock-view.js", encoding="utf-8").read()
    pin_unlock_handler = view.split("pinBtn.addEventListener")[1].split("_submitHandler")[0]
    assert "'#unlock-pin-unlock'" in pin_unlock_handler
    assert "pinInput.value" not in pin_unlock_handler


def test_login_clear_is_awaited_before_navigation():
    """Regression: the clear must run outside the encrypted_sym_key branch,
    be awaited, and complete before the redirect (navigation aborts async IDB
    deletes, leaving the stale key behind)."""
    html = open("templates/login.html", encoding="utf-8").read()
    assert "await FlaskyCrypto.clearPersistedSymmetricKey()" in html
    # Navigation must come after the awaited clear
    tail = html[html.index("if (!persist) await FlaskyCrypto.clearPersistedSymmetricKey"):]
    nav_pos = tail.index("window.location.href = '/notes'")
    assert nav_pos > 0


def test_unlock_pages_have_pin_controls(client):
    make_e2ee_user(client, "rememberpin")
    for url in ("/unlock", "/unlock?_fragment=1"):
        resp = client.get(url)
        assert resp.status_code == 200
        assert b'id="unlock-pin"' in resp.data
        assert b'id="unlock-pin-btn"' in resp.data
        # The username must be available to the unlock flow so the stored
        # record can be bound to the account.
        if url == "/unlock":
            assert b"var unlockUsername =" in resp.data
        else:
            assert b'"username":' in resp.data


def test_settings_has_pin_store_control(client):
    make_e2ee_user(client, "rememberpinsettings")
    resp = client.get("/settings?_fragment=1")
    assert resp.status_code == 200
    assert b'id="remember-key-pin"' in resp.data
    assert b'id="remember-key-pin-btn"' in resp.data
