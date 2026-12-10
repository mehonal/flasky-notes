/* Passphrase-encrypted portable recovery, also available in the read-only shell. */
(function () {
    'use strict';
    const store = window.FlaskyOfflineStore;
    const c = window.FlaskyCrypto;
    const types = new Set(['draft', 'branch', 'conflict', 'outbox', 'quarantine', 'imported']);
    const encoder = new TextEncoder();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const archiveAAD = encoder.encode('Flasky Notes offline recovery v1');
    const archiveLimit = 256 * 1024 * 1024;
    const iterations = 600_000;

    async function content(meta, key) {
        const { state, rows } = await store.tx('readonly', async (controls, records) => {
            const state = await store.check(controls, meta, false);
            const rows = [];
            for (const type of types) rows.push(...await records.all(store.range(meta.vault, type)));
            return { state, rows };
        });
        const entries = [];
        for (const row of rows) {
            const { type, id, revision } = row;
            try {
                entries.push({ type, id, revision, value: await store.unseal(meta, key, row) });
            } catch (_) {
                entries.push({ type, id, revision, opaque: {
                    iv: c.bufToBase64(row.iv.buffer), cipher: c.bufToBase64(row.cipher),
                } });
            }
        }
        return { version: 1, vault: meta.vault, keyGeneration: meta.keyGeneration,
            pendingVersion: state.pendingVersion, entries };
    }

    async function create(meta, key, password) {
        if (typeof password !== 'string' || password.length < 8) throw new Error('Use an archive passphrase with at least eight characters.');
        await store.verify(meta, key);
        const data = await content(meta, key);
        const salt = crypto.getRandomValues(new Uint8Array(32));
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const archiveKey = await c.derivePinKek(password, salt, iterations);
        const bytes = encoder.encode(JSON.stringify(data));
        if (bytes.length + 64 > archiveLimit) throw new Error('Recovery archive exceeds the file limit.');
        const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: archiveAAD }, archiveKey, bytes);
        return {
            blob: new Blob([new Uint8Array([0x46, 0x4c, 0x4f, 1]), salt, iv, ciphertext], { type: 'application/octet-stream' }),
            version: data.pendingVersion,
        };
    }

    async function deliver(archive) {
        if (window.showSaveFilePicker) {
            try {
                const handle = await window.showSaveFilePicker({ suggestedName: 'flasky-offline-recovery.flasky' });
                const stream = await handle.createWritable();
                await stream.write(archive.blob);
                await stream.close();
                return true;
            } catch (error) {
                if (error.name === 'AbortError') return false;
                if (!['SecurityError', 'NotAllowedError'].includes(error.name)) throw error;
            }
        }
        const url = URL.createObjectURL(archive.blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'flasky-offline-recovery.flasky';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        return window.confirm('Confirm after the encrypted recovery file has finished downloading.');
    }

    async function restore(meta, key, password, file) {
        if (!file || file.size < 64 || file.size > archiveLimit) throw new Error('Invalid recovery archive size.');
        await store.verify(meta, key);
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (bytes[0] !== 0x46 || bytes[1] !== 0x4c || bytes[2] !== 0x4f || bytes[3] !== 1) {
            throw new Error('Unknown archive format.');
        }
        const archiveKey = await c.derivePinKek(password, bytes.subarray(4, 36), iterations);
        const plain = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: bytes.subarray(36, 48), additionalData: archiveAAD },
            archiveKey, bytes.subarray(48),
        );
        const recovered = JSON.parse(decoder.decode(plain));
        if (recovered.version !== 1 || recovered.vault !== meta.vault || !Array.isArray(recovered.entries)) {
            throw new Error('This archive does not belong to this vault.');
        }
        const staged = [];
        for (const entry of recovered.entries) {
            if (!types.has(entry.type) || typeof entry.id !== 'string' || entry.id.length > 200
                || !['number', 'string'].includes(typeof entry.revision)
                || (!Object.hasOwn(entry, 'value') && !entry.opaque)) throw new Error('Invalid recovery record.');
            const previousGeneration = recovered.keyGeneration !== meta.keyGeneration;
            const canReplay = !previousGeneration && !entry.opaque && entry.type === 'outbox';
            if (canReplay) {
                const body = JSON.parse(entry.value.body);
                if (body.vault_id !== meta.vault || body.note_uuid !== entry.id
                    || body.key_generation !== meta.keyGeneration) throw new Error('Invalid recovered operation.');
            }
            const primary = !previousGeneration && !entry.opaque
                ? await store.seal(meta, key, entry.type, entry.id, entry.revision, entry.value) : null;
            const id = crypto.randomUUID();
            const alternate = await store.seal(meta, key, 'imported', id, id,
                { ...entry, originalKeyGeneration: recovered.keyGeneration });
            staged.push({ primary, alternate });
        }
        await store.tx('readwrite', async (controls, records) => {
            const state = await store.check(controls, meta);
            for (const { primary, alternate } of staged) {
                const slot = primary ? [meta.vault, primary.type, primary.id] : null;
                const current = slot && await records.get(slot);
                if (slot && !current) await records.put(slot, primary);
                else if (!current || current.revision !== primary.revision) {
                    await records.put([meta.vault, 'imported', alternate.id], alternate);
                }
            }
            state.pendingVersion = crypto.randomUUID();
            await controls.put(meta.vault, state);
        });
        store.notify(meta.vault, 'change');
        return staged.length;
    }

    window.FlaskyOfflineRecovery = { create, deliver, restore };
    if (!document.body.hasAttribute('data-recovery')) return;
    const unlock = document.getElementById('recovery-unlock');
    const form = document.getElementById('recovery-export');
    const status = document.getElementById('recovery-status');
    let live;
    unlock.onsubmit = async event => {
        event.preventDefault();
        const input = unlock.querySelector('input');
        const password = input.value;
        input.value = '';
        try {
            const meta = await store.control();
            if (!meta?.enabled) throw new Error('No offline vault is available in this browser.');
            live = { meta, key: await store.passwordKey(meta, password) };
            unlock.hidden = true;
            form.hidden = false;
            status.textContent = '';
        } catch (error) {
            status.textContent = error.name === 'OperationError' ? 'The password could not unlock this vault.' : error.message;
        }
    };
    form.onsubmit = async event => {
        event.preventDefault();
        const input = form.querySelector('input');
        const password = input.value;
        input.value = '';
        try {
            const saved = await deliver(await create(live.meta, live.key, password));
            status.textContent = saved ? 'Encrypted archive saved.' : 'Archive delivery was cancelled.';
        } catch (error) {
            status.textContent = error.message;
        }
    };
    store.listen(message => {
        if (live?.meta.vault === message.vault && message.event !== 'change') {
            live = null;
            form.hidden = true;
            unlock.hidden = false;
            status.textContent = 'Locked';
        }
    });
})();
