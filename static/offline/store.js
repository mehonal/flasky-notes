/* IndexedDB storage and authenticated envelopes shared by both offline shells. */
(function () {
    'use strict';
    const SCHEMA = 1;
    const types = ['control', 'records'];
    const encode = new TextEncoder();
    const decode = new TextDecoder('utf-8', { fatal: true });
    const cryptoApi = window.FlaskyCrypto;
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('flasky-offline') : null;

    function requestResult(request) {
        return new Promise((resolve, reject) => {
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    }

    async function open() {
        const request = indexedDB.open('flasky-offline');
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains('control')) db.createObjectStore('control');
            if (!db.objectStoreNames.contains('records')) db.createObjectStore('records');
        };
        return requestResult(request);
    }

    async function tx(mode, run) {
        const db = await open();
        let transaction;
        try {
            transaction = db.transaction(types, mode, mode === 'readwrite' ? { durability: 'strict' } : {});
        } catch (error) {
            if (!(error instanceof TypeError)) {
                db.close();
                throw error;
            }
            transaction = db.transaction(types, mode);
        }
        const complete = new Promise((resolve, reject) => {
            transaction.oncomplete = resolve;
            transaction.onabort = () => reject(transaction.error || new Error('Storage write interrupted.'));
        });
        // The transaction may abort while the callback is awaiting a request.
        complete.catch(() => {});
        const stores = types.map(type => {
            const store = transaction.objectStore(type);
            return {
                get: key => requestResult(store.get(key)),
                put: (key, value) => requestResult(store.put(value, key)),
                delete: key => requestResult(store.delete(key)),
                all: range => requestResult(store.getAll(range)),
                keys: range => requestResult(store.getAllKeys(range)),
            };
        });
        try {
            const result = await run(...stores);
            await complete;
            return result;
        } catch (error) {
            try { transaction.abort(); } catch (_) { /* already finished */ }
            await complete.catch(() => {});
            throw error;
        } finally {
            db.close();
        }
    }

    const range = (vault, type) => type
        ? IDBKeyRange.bound([vault, type], [vault, type, []])
        : IDBKeyRange.bound([vault], [vault, []]);
    const control = vault => tx('readonly', async controls => {
        const id = vault || await controls.get('active-vault');
        return id ? await controls.get(id) : null;
    });
    const hasEnrollment = () => tx('readonly', async controls => (await controls.all()).some(state => state?.enabled));
    const list = (vault, type) => tx('readonly', (_, records) => records.all(range(vault, type)));
    const notify = (vault, event) => channel?.postMessage({ vault, event });
    const listen = callback => channel?.addEventListener('message', event => {
        if (typeof event.data?.vault === 'string' && ['lock', 'change', 'disable', 'checkpoint'].includes(event.data.event)) {
            callback(event.data);
        }
    });

    function aad(meta, type, id, revision) {
        return encode.encode(JSON.stringify([meta.vault, meta.keyGeneration, type, id, revision]));
    }

    async function seal(meta, key, type, id, revision, value) {
        if (!key || key.algorithm?.name !== 'AES-GCM') throw new Error('Vault is locked.');
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const cipher = await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv, additionalData: aad(meta, type, id, revision) },
            key, encode.encode(JSON.stringify(value)),
        );
        return { type, id, revision, iv, cipher };
    }

    async function unseal(meta, key, row) {
        if (!key) throw new Error('Vault is locked.');
        const plain = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: row.iv, additionalData: aad(meta, row.type, row.id, row.revision) },
            key, row.cipher,
        );
        return JSON.parse(decode.decode(plain));
    }

    class LockError extends Error {}

    async function check(controls, meta, writing = true) {
        const current = await controls.get(meta.vault);
        if (!current || !current.enabled || current.epoch !== meta.epoch || current.build !== meta.build
            || current.schema !== SCHEMA) {
            throw new LockError('The offline vault was locked or changed in another tab.');
        }
        if (writing && current.writeGate === false) throw new Error('The offline editor is waiting for an update.');
        return current;
    }

    async function passwordKey(meta, password) {
        const { kek } = await cryptoApi.deriveKeys(password, meta.salt);
        const key = await cryptoApi.unwrapSymmetricKey(meta.wrap, kek);
        await verify(meta, key);
        return key;
    }

    async function verify(meta, key) {
        if (await unseal(meta, key, meta.verifier) !== meta.enrollment) {
            throw new Error('Vault key verification failed.');
        }
        return key;
    }

    async function enroll(capability, enrollment, password, build) {
        const { kek } = await cryptoApi.deriveKeys(password, capability.key_salt);
        const key = await cryptoApi.unwrapSymmetricKey(capability.wrapped_key, kek);
        const meta = {
            vault: capability.vault_id, enrollment, keyGeneration: capability.key_generation,
            salt: capability.key_salt, wrap: capability.wrapped_key, epoch: 0,
            autosave: capability.autosave, schema: SCHEMA, build,
            cursor: null, stage: null, ready: false, enabled: true, username: capability.username,
            sessionMarker: capability.session_marker,
        };
        meta.verifier = await seal(meta, key, 'enrollment', enrollment, SCHEMA, enrollment);
        await verify(meta, key);
        await tx('readwrite', async controls => {
            const current = await controls.get(meta.vault);
            if (current?.enabled) throw new Error('This vault already has offline data.');
            if (current?.revocation) throw new Error('Reconnect to finish disabling the previous enrollment.');
            await controls.put(meta.vault, meta);
            await controls.put('active-vault', meta.vault);
        });
        return { meta, key };
    }

    async function checkpoint(meta, key, noteId, expected, values, base, intent, lineage) {
        const generation = crypto.randomUUID();
        const value = { values, base, intent, parent: expected, noteId, lineage: lineage || generation };
        const row = await seal(meta, key, 'draft', noteId, generation, value);
        const branch = await seal(meta, key, 'branch', generation, generation, { ...value, lineage: generation });
        const result = await tx('readwrite', async (controls, records) => {
            const state = await check(controls, meta);
            const current = await records.get([meta.vault, 'draft', noteId]);
            if ((current?.revision || null) !== expected) {
                await records.put([meta.vault, 'branch', generation], branch);
                state.pendingVersion = crypto.randomUUID();
                await controls.put(meta.vault, state);
                return { generation, branch: true };
            }
            await records.put([meta.vault, 'draft', noteId], row);
            state.pendingVersion = crypto.randomUUID();
            await controls.put(meta.vault, state);
            return { generation, branch: false };
        });
        notify(meta.vault, 'change');
        return result;
    }

    async function setDirty(meta, tab, dirty) {
        await tx('readwrite', async controls => {
            const state = await check(controls, meta);
            state.editors ||= {};
            if (dirty) state.editors[tab] = true;
            else delete state.editors[tab];
            await controls.put(meta.vault, state);
        });
    }

    async function quiesce(meta) {
        const token = crypto.randomUUID();
        await tx('readwrite', async controls => {
            const state = await check(controls, meta);
            if (state.quiesce?.until > Date.now()) throw new Error('Another tab is saving or locking this vault.');
            state.quiesce = { token, until: Date.now() + 30_000 };
            await controls.put(meta.vault, state);
        });
        notify(meta.vault, 'checkpoint');
        return token;
    }

    async function endQuiesce(meta, token) {
        await tx('readwrite', async controls => {
            const state = await controls.get(meta.vault);
            if (state?.quiesce?.token === token) {
                delete state.quiesce;
                await controls.put(meta.vault, state);
            }
        });
        notify(meta.vault, 'change');
    }

    function checkQuiesced(state, token, discard) {
        if (state.quiesce?.token !== token || state.quiesce.until <= Date.now()) {
            throw new Error('The cross-tab checkpoint expired. Try again.');
        }
        if (!discard && Object.keys(state.editors || {}).length) {
            throw new Error('A tab still has unsaved edits. Check its editor and try again.');
        }
    }

    async function lock(meta, remote, token, discard) {
        await tx('readwrite', async controls => {
            const state = await check(controls, meta);
            checkQuiesced(state, token, discard);
            state.epoch += 1;
            if (remote) state.signedOut = true;
            delete state.quiesce;
            state.editors = {};
            state.claim = null;
            await controls.put(meta.vault, state);
        });
        cryptoApi.clearSymmetricKey();
        notify(meta.vault, 'lock');
    }

    async function disable(meta, expectedVersion, token, discard) {
        await tx('readwrite', async (controls, records) => {
            const state = await check(controls, meta);
            checkQuiesced(state, token, discard);
            if (state.pendingVersion !== expectedVersion) throw new Error('New pending work needs review before removal.');
            await controls.put(meta.vault, {
                vault: state.vault, enabled: false, epoch: state.epoch + 1,
                revocation: { enrollment: state.enrollment, vault: state.vault },
            });
            if (await controls.get('active-vault') === meta.vault) await controls.delete('active-vault');
            for (const id of await records.keys(range(meta.vault))) await records.delete(id);
        });
        notify(meta.vault, 'disable');
    }

    async function stageBuild(meta, token, build) {
        const upgrade = { token, build, from: meta.build, schema: SCHEMA, until: Date.now() + 10 * 60_000 };
        await tx('readwrite', async controls => {
            const state = await check(controls, meta);
            checkQuiesced(state, token, false);
            state.upgrade = { ...upgrade, pendingVersion: state.pendingVersion, cursor: state.cursor };
            state.writeGate = false;
            delete state.quiesce;
            await controls.put(meta.vault, state);
        });
    }

    async function cancelBuild(meta) {
        await tx('readwrite', async controls => {
            const state = await check(controls, meta, false);
            if (state.upgrade?.token !== meta.upgrade?.token) return;
            delete state.upgrade;
            state.writeGate = true;
            await controls.put(meta.vault, state);
        });
        notify(meta.vault, 'change');
    }

    async function selectBuild(meta, token) {
        const state = await tx('readwrite', async controls => {
            const current = await check(controls, meta, false);
            const staged = current.upgrade;
            if (!staged || staged.token !== token || staged.from !== current.build
                || staged.until <= Date.now() || staged.schema !== SCHEMA
                || staged.pendingVersion !== current.pendingVersion || staged.cursor !== current.cursor) {
                throw new Error('The offline update changed. Reopen the current editor to retry.');
            }
            current.build = staged.build;
            current.schema = staged.schema;
            current.writeGate = true;
            delete current.upgrade;
            await controls.put(meta.vault, current);
            return current;
        });
        notify(meta.vault, 'lock');
        return state;
    }

    window.FlaskyOfflineStore = {
        SCHEMA, LockError, tx, range, control, hasEnrollment, list, seal, unseal, check, verify, passwordKey, enroll,
        checkpoint, setDirty, quiesce, endQuiesce, lock, disable, notify, listen,
        stageBuild, cancelBuild, selectBuild,
    };
})();
