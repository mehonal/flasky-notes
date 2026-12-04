/**
 * Unlock view module — shown when the symmetric key is missing from
 * sessionStorage. Derives keys from the password, unwraps the stored
 * symmetric key, stores it, then closes the overlay and re-initializes
 * E2EE so the editor can decrypt notes.
 */
(function () {
    'use strict';

    var _form = null;
    var _submitHandler = null;

    async function init(container) {
        var root = container.querySelector('#unlock-root');
        if (!root) return;

        var dataEl = root.querySelector('#unlock-data');
        var data = {};
        if (dataEl) {
            try { data = JSON.parse(dataEl.textContent); } catch (e) { /* */ }
        }
        var encSymKey = data.encrypted_sym_key;
        var keySalt = data.key_salt;

        _form = root.querySelector('#unlock-form');
        var errorEl = root.querySelector('#unlock-error');
        var statusEl = root.querySelector('#unlock-status');
        var btn = root.querySelector('#unlock-btn');
        var rememberEl = root.querySelector('#unlock-remember');
        var pinWrap = root.querySelector('#unlock-pin-wrap');
        var pinInput = root.querySelector('#unlock-pin');
        var pinBtn = root.querySelector('#unlock-pin-btn');
        var pinError = root.querySelector('#unlock-pin-error');
        if (rememberEl && typeof FlaskyCrypto.getPersistedKeyType === 'function') {
            FlaskyCrypto.getPersistedKeyType().then(function (type) {
                // Default to checked only for a plain stored key; a PIN-protected
                // record must not be silently downgraded by a checked box.
                rememberEl.checked = type === 'plain';
                if (pinWrap) pinWrap.style.display = type ? 'block' : 'none';
            });
        }
        if (rememberEl && pinWrap) {
            rememberEl.addEventListener('change', function () {
                pinWrap.style.display = rememberEl.checked ? 'block' : 'none';
            });
        }
        // If a PIN-protected key exists on this device, offer PIN unlock
        if (typeof FlaskyCrypto.getPersistedKeyType === 'function') {
            FlaskyCrypto.getPersistedKeyType().then(function (type) {
                if (type === 'pin') {
                    var sec = root.querySelector('#unlock-pin-section');
                    if (sec) sec.style.display = 'block';
                }
            });
        }
        if (pinBtn) {
            pinBtn.addEventListener('click', async function () {
                if (!pinInput || !pinInput.value) return;
                pinError.style.display = 'none';
                pinBtn.disabled = true;
                var key = await FlaskyCrypto.unlockWithPin(pinInput.value);
                pinBtn.disabled = false;
                if (!key) {
                    pinError.textContent = 'Wrong PIN.';
                    pinError.style.display = 'block';
                    return;
                }
                pinInput.value = '';
                _closeAndReinit();
            });
        }

        _submitHandler = async function (e) {
            e.preventDefault();
            errorEl.style.display = 'none';
            statusEl.style.display = 'block';
            statusEl.textContent = 'Deriving keys...';
            btn.disabled = true;

            var password = root.querySelector('#unlock-password').value;
            var remember = rememberEl ? rememberEl.checked : false;
            var pin = pinInput ? pinInput.value : '';

            try {
                var keys = await FlaskyCrypto.deriveKeys(password, keySalt);
                statusEl.textContent = 'Unwrapping key...';
                var symKey = await FlaskyCrypto.unwrapSymmetricKey(encSymKey, keys.kek);
                // With a PIN, store only the wrapped blob; otherwise a plain
                // non-extractable key handle is persisted.
                await FlaskyCrypto.storeSymmetricKey(symKey, remember && !pin);
                if (remember && pin) {
                    await FlaskyCrypto.persistSymmetricKey(pin);
                }
                // Apply the chosen state: unchecked means "don't remember",
                // so any previously stored key for this browser is removed
                // entirely (it could belong to a different account).
                if (!remember) await FlaskyCrypto.clearPersistedSymmetricKey();

                statusEl.textContent = 'Unlocking...';
                _closeAndReinit();
            } catch (err) {
                errorEl.textContent = 'Incorrect password. Please try again.';
                errorEl.style.display = 'block';
                statusEl.style.display = 'none';
                btn.disabled = false;
            }
        };

        _form.addEventListener('submit', _submitHandler);

        var pwInput = root.querySelector('#unlock-password');
        if (pwInput) pwInput.focus();
    }

    function destroy() {
        if (_form && _submitHandler) {
            _form.removeEventListener('submit', _submitHandler);
        }
        _form = null;
        _submitHandler = null;
    }

    function _closeAndReinit() {
        if (window.FlaskyRouter && typeof window.FlaskyRouter.closeOverlay === 'function') {
            window.FlaskyRouter.closeOverlay();
        }
        if (typeof window.afterUnlockReinit === 'function') {
            window.afterUnlockReinit();
        }
    }

    window.FlaskyUnlockView = { init: init, destroy: destroy };
})();