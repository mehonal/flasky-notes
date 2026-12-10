/* Entry points from the signed-in Flask editor and Settings. */
(function () {
    'use strict';
    const store = window.FlaskyOfflineStore;
    const sync = window.FlaskyOfflineSync;
    const vault = document.body.dataset.vault;
    const editorPath = /^\/note\/(\d+)$/;
    let meta;

    function linkToEditor(path = location.pathname) {
        const id = editorPath.exec(path)?.[1];
        return '/offline/editor' + (id && id !== '0' ? '?note=' + id : '');
    }

    async function enterEditor(path) {
        if (typeof window._flaskyBeforeLeaveEditor === 'function' && !await window._flaskyBeforeLeaveEditor()) return;
        location.assign(linkToEditor(path));
    }

    async function ensureShell() {
        if (!navigator.serviceWorker || !navigator.storage || !window.isSecureContext) {
            throw new Error('Offline mode needs a secure browser connection and storage access.');
        }
        const registration = await navigator.serviceWorker.register('/offline/sw.js', { scope: '/', updateViaCache: 'none' });
        const worker = registration.installing || registration.waiting || registration.active;
        if (!worker) throw new Error('The offline editor could not be installed.');
        if (worker.state !== 'activated') {
            await new Promise((resolve, reject) => {
                const stateChanged = () => {
                    if (worker.state === 'activated') resolve();
                    if (worker.state === 'redundant') reject(new Error('The offline editor could not be installed.'));
                };
                worker.addEventListener('statechange', stateChanged);
                stateChanged();
                setTimeout(() => reject(new Error('The offline editor installation timed out.')), 30_000);
            });
        }
        const installed = await new Promise((resolve, reject) => {
            const channel = new MessageChannel();
            channel.port1.onmessage = event => resolve(event.data);
            worker.postMessage('offline-build', [channel.port2]);
            setTimeout(() => reject(new Error('The offline editor did not respond.')), 5_000);
        });
        if (installed.schema !== store.SCHEMA) throw new Error('The installed editor uses an incompatible storage schema.');
        const cachesToCheck = [
            ['flasky-offline-editor-', '/offline/editor'],
            ['flasky-offline-recovery-', '/offline/recovery'],
        ];
        for (const [prefix, path] of cachesToCheck) {
            const assets = await caches.open(prefix + installed.build);
            const shell = await assets.match(path);
            if (shell?.headers.get('X-Flasky-Offline-Build') !== installed.build) {
                throw new Error('The offline editor or recovery page is incomplete.');
            }
        }
        return installed.build;
    }

    function showEnrollment() {
        const modal = document.createElement('dialog');
        modal.className = 'flasky-offline-enrollment';
        modal.innerHTML = '<form><h2>Offline mode</h2><p>Save an encrypted copy of your text notes on this browser. Removing browser data or losing this device can erase changes that are still on this device.</p><label>Vault password <input type="password" required autocomplete="current-password"></label><p role="status"></p><button type="submit">Enable offline mode</button> <button type="button">Close</button></form>';
        const form = modal.querySelector('form');
        const password = modal.querySelector('input');
        const status = modal.querySelector('[role=status]');
        const submit = modal.querySelector('[type=submit]');
        modal.querySelector('[type=button]').onclick = () => modal.close();
        modal.addEventListener('close', () => modal.remove(), { once: true });
        document.body.append(modal);
        modal.showModal();
        form.onsubmit = async event => {
            event.preventDefault();
            submit.disabled = true;
            const persist = navigator.storage?.persist?.().catch(() => false);
            const secret = password.value;
            password.value = '';
            try {
                const cap = await sync.capability();
                if (cap.vault_id !== vault || !cap.session_eligible) throw new Error('Sign in again before enabling offline mode.');
                if (!cap.enrollment_enabled) throw new Error('Offline enrollment is paused.');
                const build = await ensureShell();
                const enrollment = crypto.randomUUID();
                const enrolled = await store.enroll(cap, enrollment, secret, build);
                meta = enrolled.meta;
                await sync.request('/api/offline/enrollments', {
                    method: 'POST', token: cap.csrf_token,
                    body: { ...sync.identity(meta), enrollment_id: enrollment },
                });
                status.textContent = 'Downloading notes for offline use…';
                const blocked = await sync.synchronize(meta, enrolled.key);
                status.textContent = blocked ? 'Some notes need review before offline mode is ready.' : 'Ready offline.';
                if (!blocked && persist) persist.then(persistent => {
                    if (!persistent) status.textContent += ' This browser may remove stored data when storage is low.';
                });
                submit.textContent = 'Open offline editor';
                submit.type = 'button';
                submit.onclick = () => enterEditor(location.pathname);
            } catch (error) {
                status.textContent = error.name === 'OperationError' ? 'The vault password could not unlock the key.' : error.message;
                if (meta?.enabled) {
                    submit.textContent = 'Resume in offline editor';
                    submit.type = 'button';
                    submit.onclick = () => enterEditor(location.pathname);
                }
            } finally {
                submit.disabled = false;
            }
        };
    }

    document.addEventListener('click', event => {
        if (meta?.enabled && event.target.closest('a[href="/logout"]')) {
            event.preventDefault();
            (async () => {
                const state = await store.control(vault);
                const token = await store.quiesce(state);
                try {
                    const saved = typeof window._flaskyBeforeLeaveEditor !== 'function'
                        || await window._flaskyBeforeLeaveEditor();
                    let uncommitted;
                    for (let remaining = 20; remaining > 0; remaining -= 1) {
                        uncommitted = Object.keys((await store.control(vault)).editors || {}).length > 0;
                        if (!uncommitted) break;
                        await new Promise(resolve => setTimeout(resolve, 100));
                    }
                    if ((!saved || uncommitted) && !window.confirm('Some tabs could not save their latest edits. Explicitly discard those unsaved changes and sign out?')) return;
                    await store.lock(state, true, token, !saved || uncommitted);
                    location.assign('/logout');
                } finally {
                    await store.endQuiesce(state, token);
                }
            })().catch(error => window.alert(error.message));
            return;
        }
        if (event.target.closest('[data-offline-settings]')) {
            event.preventDefault();
            if (meta?.enabled) enterEditor(location.pathname);
            else showEnrollment();
        }
    });

    store.listen(message => {
        if (message.vault !== vault) return;
        if (message.event === 'lock') location.reload();
        else store.control(vault).then(state => {
            meta = state;
            if (state?.ready && message.event === 'change' && editorPath.test(location.pathname)) {
                return enterEditor(location.pathname);
            }
        }).catch(() => {});
    });

    (async () => {
        meta = await store.control(vault);
        if (!meta?.enabled) {
            await store.tx('readwrite', async controls => {
                const active = await controls.get('active-vault');
                if (active && active !== vault) await controls.delete('active-vault');
            });
        }
        if (meta?.revocation) {
            const cap = await sync.capability();
            if (cap.vault_id === vault && cap.session_eligible) {
                await sync.request('/api/offline/enrollments/' + meta.revocation.enrollment, {
                    method: 'DELETE', token: cap.csrf_token, body: { vault_id: vault },
                }).catch(error => { if (error.status !== 404) throw error; });
                await store.tx('readwrite', async controls => {
                    const state = await controls.get(vault);
                    if (state?.revocation?.enrollment === meta.revocation.enrollment) await controls.delete(vault);
                });
                meta = null;
            }
        }
        if (!meta?.enabled) return;
        await store.tx('readwrite', async controls => {
            const live = await controls.get(vault);
            if (live?.enabled) await controls.put('active-vault', vault);
        });
        if (editorPath.test(location.pathname)) {
            location.replace(linkToEditor());
        }
    })().catch(() => { /* Online editing is available when IndexedDB is disabled. */ });

    window.FlaskyOfflineBridge = {
        canOpen: () => Boolean(meta?.enabled),
        enterEditor,
    };
})();
