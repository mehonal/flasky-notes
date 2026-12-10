/* Conditional sync. Each submitted request is committed locally before sending. */
(function () {
    'use strict';
    const store = window.FlaskyOfflineStore;
    const c = window.FlaskyCrypto;
    const NOTE_FIELDS = ['title', 'content', 'properties', 'category_id', 'icon', 'icon_color'];
    const validUuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
    const validRevision = value => Number.isSafeInteger(value) && value > 0;
    const lease = 45_000;
    const isObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
    const tab = crypto.randomUUID?.();

    class SyncError extends Error {
        constructor(reason, status) {
            super(reason);
            this.reason = reason;
            this.status = status;
        }
    }

    async function request(path, { enrollment, token, body, method = 'GET', terminal = false } = {}) {
        const headers = {};
        if (enrollment) headers['X-Offline-Enrollment'] = enrollment;
        if (token) headers['X-CSRFToken'] = token;
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        const response = await fetch(path, {
            method, headers, body: typeof body === 'string' ? body : body === undefined ? undefined : JSON.stringify(body),
            credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(30_000),
        });
        if (response.status === 204) return null;
        const data = await response.json();
        if (!response.ok && !(terminal && data.operation_id && data.outcome)) {
            throw new SyncError(data.error || 'request_failed', response.status);
        }
        return data;
    }

    const capability = meta => request('/api/offline/capability', { enrollment: meta?.enrollment });
    const authorization = (meta, cap) => ({
        enrollment: meta.enrollment, token: cap.csrf_token,
    });
    const identity = meta => ({ vault_id: meta.vault, key_generation: meta.keyGeneration });

    async function checkedCapability(meta, key) {
        await store.verify(meta, key);
        await store.tx('readonly', controls => store.check(controls, meta, false));
        const cap = await capability(meta);
        if (!cap.session_eligible) throw new SyncError('reauthenticate', 401);
        if (cap.vault_id !== meta.vault) throw new SyncError('different_vault', 409);
        if (cap.protocol !== 1 || cap.shell !== String(store.SCHEMA)) throw new SyncError('upgrade_required', 409);
        return cap;
    }

    async function decryptFields(kind, fields, key) {
        if (kind === 'folder') return { ...fields, name: fields.name ? await c.decrypt(fields.name, key) : '' };
        const result = {};
        for (const field of NOTE_FIELDS) {
            const value = fields[field];
            if (field === 'properties') {
                const props = isObject(value) ? value : value == null || value === '' || value === '{}'
                    ? {} : JSON.parse(await c.decrypt(value, key));
                if (!isObject(props)) throw new Error('Invalid note properties.');
                result[field] = props;
            } else if (field === 'title' || field === 'content') {
                result[field] = value == null || value === '' ? '' : await c.decrypt(value, key);
            } else {
                result[field] = value ?? null;
            }
        }
        return result;
    }

    async function encryptFields(fields, key) {
        if (!key) throw new Error('Vault is locked.');
        const result = {};
        for (const field of NOTE_FIELDS) {
            if (field === 'properties') result[field] = await c.encrypt(JSON.stringify(fields[field]), key);
            else if (field === 'title' || field === 'content') result[field] = await c.encrypt(fields[field], key);
            else result[field] = fields[field];
        }
        return result;
    }

    async function preflight(meta, cap, key) {
        let after = 0;
        const blockers = [];
        do {
            const page = await request('/api/offline-repair/records?after=' + after);
            for (const entry of page.records) {
                const path = '/api/offline-repair/records/' + entry.kind + '/' + entry.id;
                try {
                    const record = await request(path);
                    await decryptFields(record.kind, record.fields, key);
                    await request(path, {
                        method: 'POST', token: cap.csrf_token,
                        body: { ...identity(meta), revision: record.revision },
                    });
                } catch (error) {
                    if (error instanceof SyncError && ![404, 409, 422].includes(error.status)) throw error;
                    blockers.push(entry);
                }
            }
            after = page.continuation;
        } while (after !== null);
        return blockers;
    }

    function assertPage(meta, stage, page, index) {
        if (page.vault_id !== meta.vault || page.snapshot_id !== stage.id || page.start !== stage.start
            || page.upper !== stage.upper || !Number.isSafeInteger(page.upper) || page.upper < (stage.start ?? 0)
            || page.page !== index || page.final !== (page.continuation === null)
            || (!page.final && page.continuation !== index + 1) || typeof page.data !== 'string') {
            throw new Error('The offline snapshot was incomplete or inconsistent.');
        }
    }

    async function budget(projected) {
        if (!navigator.storage?.estimate) return;
        const { usage, quota } = await navigator.storage.estimate();
        if (quota && usage + projected > quota * 0.8) throw new SyncError('device_storage', 507);
    }

    async function clearStage(meta, id = null, onlyAbandoned = false) {
        await store.tx('readwrite', async (controls, records) => {
            const state = await store.check(controls, meta);
            if ((id && state.stage?.id !== id) || (onlyAbandoned && state.stage)) return;
            for (const type of ['page', 'staged']) {
                for (const key of await records.keys(store.range(meta.vault, type))) await records.delete(key);
            }
            state.stage = null;
            await controls.put(meta.vault, state);
        });
    }

    async function startStage(meta, key, auth, full) {
        const state = await store.control(meta.vault);
        if (state.stage) return state.stage;
        await clearStage(meta, null, true);
        const start = full ? null : state.cursor;
        const first = await request('/api/offline/manifest' + (start === null ? '' : '?cursor=' + start), auth);
        if (!validUuid(first.snapshot_id)) throw new Error('Invalid snapshot identity.');
        const stage = { id: first.snapshot_id, cursor: state.cursor, start, upper: first.upper,
            manifest: 0, records: 0, manifestCount: 0, recordsCount: 0 };
        assertPage(meta, stage, first, 0);
        await budget(first.data.length * 2);
        const row = await store.seal(meta, key, 'page', stage.id + '/manifest/0', 0, first.data);
        return store.tx('readwrite', async (controls, records) => {
            const live = await store.check(controls, meta);
            if (live.stage || live.cursor !== stage.cursor) throw new SyncError('snapshot_superseded', 409);
            await records.put([meta.vault, 'page', row.id], row);
            stage.manifest = first.continuation;
            stage.manifestCount = 1;
            live.stage = stage;
            await controls.put(meta.vault, live);
            return stage;
        });
    }

    async function download(meta, key, auth, stage, stream) {
        while (stage[stream] !== null) {
            const index = stage[stream];
            const path = stream === 'manifest'
                ? '/api/offline/manifest?snapshot_id=' + stage.id + '&page=' + index
                : '/api/offline/snapshots/' + stage.id + '?page=' + index;
            const page = await request(path, auth);
            assertPage(meta, stage, page, index);
            await budget(page.data.length * 2);
            const row = await store.seal(meta, key, 'page', stage.id + '/' + stream + '/' + index, index, page.data);
            await store.tx('readwrite', async (controls, records) => {
                const state = await store.check(controls, meta);
                if (state.stage?.id !== stage.id || state.cursor !== stage.cursor || state.stage[stream] !== index) {
                    throw new SyncError('snapshot_superseded', 409);
                }
                await records.put([meta.vault, 'page', row.id], row);
                state.stage[stream] = page.continuation;
                state.stage[stream + 'Count'] = index + 1;
                await controls.put(meta.vault, state);
            });
            stage[stream] = page.continuation;
            stage[stream + 'Count'] = index + 1;
        }
    }

    async function* lines(meta, key, stage, stream) {
        let buffer = '';
        for (let index = 0; index < stage[stream + 'Count']; index += 1) {
            const row = await store.tx('readonly', (_, records) =>
                records.get([meta.vault, 'page', stage.id + '/' + stream + '/' + index]));
            if (!row) throw new SyncError('snapshot_format', 410);
            buffer += atob(await store.unseal(meta, key, row));
            let end;
            while ((end = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, end);
                buffer = buffer.slice(end + 1);
                try { yield JSON.parse(line); }
                catch (_) { throw new SyncError('snapshot_format', 410); }
            }
        }
        if (buffer || !stage[stream + 'Count']) throw new SyncError('snapshot_format', 410);
    }

    const entryId = entry => entry.kind === 'note' ? entry.uuid : String(entry.id);
    function validEntry(entry, previous, upper) {
        return entry && ['note', 'folder'].includes(entry.kind)
            && Number.isSafeInteger(entry.id) && entry.id > 0
            && (entry.kind === 'note' ? validUuid(entry.uuid) : entry.uuid === null)
            && validRevision(entry.revision) && entry.revision > previous && entry.revision <= upper
            && typeof entry.deleted === 'boolean' && typeof entry.blocked === 'boolean'
            && !(entry.deleted && entry.blocked);
    }

    async function commitSnapshot(meta, key, stage, legacyBlockers) {
        const manifest = lines(meta, key, stage, 'manifest');
        const seen = new Set();
        const blocked = new Map(legacyBlockers.map(entry => [entry.kind + '/' + entryId(entry), entry]));
        let previous = stage.start ?? 0;
        for await (const entry of lines(meta, key, stage, 'records')) {
            const match = await manifest.next();
            if (match.done || !validEntry(entry, previous, stage.upper)
                || Object.keys(match.value).some(name => match.value[name] !== entry[name])) {
                throw new SyncError('snapshot_format', 410);
            }
            previous = entry.revision;
            const id = entryId(entry);
            const identity = entry.kind + '/' + id;
            if (seen.has(identity)) throw new Error('Duplicate snapshot record.');
            seen.add(identity);
            let row;
            if (!entry.deleted && !entry.blocked) {
                try {
                    if (entry.kind === 'note' && (entry.fields?.uuid !== id || entry.fields?.revision !== entry.revision
                        || entry.fields?.id !== entry.id)) throw new Error('Record identity mismatch.');
                    const fields = await decryptFields(entry.kind, entry.fields, key);
                    blocked.delete(identity);
                    row = await store.seal(meta, key, entry.kind, id, entry.revision,
                        { ...entry, fields, missing: Boolean(entry.fields.missing_destination) });
                } catch (error) {
                    blocked.set(identity, entry);
                    row = await store.seal(meta, key, 'quarantine', identity + '/' + entry.revision, entry.revision, entry);
                }
            } else if (entry.deleted) {
                if (entry.fields !== null) throw new SyncError('snapshot_format', 410);
                blocked.delete(identity);
                row = await store.seal(meta, key, entry.kind, id, entry.revision, entry);
            } else {
                if (entry.fields !== null) throw new Error('Invalid blocked record.');
                blocked.set(identity, entry);
            }
            if (row) {
                await budget(row.cipher.byteLength);
                await store.tx('readwrite', async (controls, records) => {
                    const state = await store.check(controls, meta);
                    if (state.stage?.id !== stage.id) throw new SyncError('snapshot_superseded', 409);
                    await records.put([meta.vault, 'staged', row.type + '/' + row.id], row);
                });
            }
        }
        if (!(await manifest.next()).done || (previous !== stage.upper && (stage.start ?? 0) !== stage.upper)) {
            throw new SyncError('snapshot_format', 410);
        }
        await store.tx('readwrite', async (controls, records) => {
            const current = await store.check(controls, meta);
            if (current.stage?.id !== stage.id || current.cursor !== stage.cursor) {
                throw new SyncError('snapshot_superseded', 409);
            }
            const staged = await records.all(store.range(meta.vault, 'staged'));
            for (const row of staged) {
                if (blocked.size && row.type !== 'quarantine') continue;
                const id = [meta.vault, row.type, row.id];
                const old = await records.get(id);
                if (!old || old.revision < row.revision) await records.put(id, row);
            }
            if (!blocked.size) {
                current.ready = true;
                current.cursor = stage.upper;
            }
            current.blocked = Array.from(blocked.values(), ({ kind, id, uuid, revision }) => ({ kind, id, uuid, revision }));
            current.stage = null;
            for (const type of ['page', 'staged']) {
                for (const id of await records.keys(store.range(meta.vault, type))) await records.delete(id);
            }
            await controls.put(meta.vault, current);
        });
        store.notify(meta.vault, 'change');
        return blocked.size;
    }

    async function pull(meta, cap, key, blockers) {
        const auth = authorization(meta, cap);
        for (let attempt = 0; attempt < 2; attempt += 1) {
            let stage;
            try {
                stage = await startStage(meta, key, auth, attempt > 0);
                await download(meta, key, auth, stage, 'manifest');
                await download(meta, key, auth, stage, 'records');
                const blocked = await commitSnapshot(meta, key, stage, blockers);
                await request('/api/offline/snapshots/' + stage.id + '/complete', {
                    ...auth, method: 'POST',
                }).catch(() => { /* The completed snapshot can expire on the server. */ });
                return blocked;
            } catch (error) {
                if (error.status !== 410) throw error;
                await clearStage(meta, stage?.id);
                if (stage?.id) await request('/api/offline/snapshots/' + stage.id + '/complete', {
                    ...auth, method: 'POST',
                }).catch(() => {});
                if (attempt > 0) throw error;
            }
        }
        return 0;
    }

    function canonical(value) {
        if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
        if (!value || typeof value !== 'object') return JSON.stringify(value);
        return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
    }

    const same = (left, right) => Boolean(left && right && (left.deleted && right.deleted
        || !left.deleted && !right.deleted && canonical(left.fields) === canonical(right.fields)));
    const intentVersion = draft => draft.intent === 'delete' ? { deleted: true } : { deleted: false, fields: draft.values };

    async function read(meta, key, type, id) {
        const row = await store.tx('readonly', (_, records) => records.get([meta.vault, type, id]));
        return row ? { row, value: await store.unseal(meta, key, row) } : null;
    }

    async function claim(meta, exclusive = false) {
        return store.tx('readwrite', async controls => {
            const state = await store.check(controls, meta);
            if (state.quiesce?.until > Date.now()) return false;
            if (!exclusive && state.claim?.owner !== tab && state.claim?.until > Date.now()) return false;
            state.claim = { owner: tab, until: Date.now() + lease };
            await controls.put(meta.vault, state);
            return true;
        });
    }

    async function release(meta) {
        await store.tx('readwrite', async controls => {
            const state = await controls.get(meta.vault);
            if (state?.claim?.owner === tab) {
                state.claim = null;
                await controls.put(meta.vault, state);
            }
        });
    }

    function withClaim(meta, run) {
        async function underClaim(exclusive) {
            if (!await claim(meta, exclusive)) throw new SyncError('sync_in_another_tab', 409);
            try {
                return await run();
            } finally {
                await release(meta);
            }
        }
        // A browser lock is released on tab exit. The durable lease is the
        // fallback in browsers without the lock API.
        if (navigator.locks) {
            return navigator.locks.request('flasky-offline-sync:' + meta.vault, { ifAvailable: true }, lock => {
                if (!lock) throw new SyncError('sync_in_another_tab', 409);
                return underClaim(true);
            });
        }
        return underClaim(false);
    }

    async function prepare(meta, key, row, draft, current, review) {
        const kind = review?.kind || (draft.intent === 'delete' ? 'delete' : current?.deleted ? 'restore'
            : current ? 'update' : 'create');
        const body = {
            ...identity(meta), operation_id: crypto.randomUUID(), note_uuid: row.id,
            kind, expected_revision: current?.revision ?? null,
        };
        if (['create', 'update', 'restore'].includes(kind)) body.fields = await encryptFields(draft.values, key);
        if (kind === 'save_both') {
            body.copy_uuid = crypto.randomUUID();
            body.delete_local = draft.intent === 'delete';
            if (!body.delete_local) body.fields = await encryptFields(draft.values, key);
            else if (current.missing && review?.destination) body.destination_id = review.destination;
        }
        const payload = { body: JSON.stringify(body), draft, kind };
        const outbox = await store.seal(meta, key, 'outbox', row.id, row.revision, payload);
        return store.tx('readwrite', async (controls, records) => {
            const state = await store.check(controls, meta);
            const live = await records.get([meta.vault, 'draft', row.id]);
            const head = await records.get([meta.vault, 'note', row.id]);
            if (live?.revision !== row.revision || head?.revision !== current?.revision
                || await records.get([meta.vault, 'outbox', row.id])) return null;
            await records.put([meta.vault, 'outbox', row.id], outbox);
            state.pendingVersion = crypto.randomUUID();
            await controls.put(meta.vault, state);
            return { row: outbox, value: payload };
        });
    }

    async function accept(meta, key, outbox, result) {
        const id = outbox.row.id;
        const operation = JSON.parse(outbox.value.body);
        if (result.operation_id !== operation.operation_id) throw new Error('Receipt identity mismatch.');
        if (result.outcome === 'committed' && (
            result.current?.uuid !== id || !validRevision(result.current.revision)
            || (result.copy && result.copy.uuid !== operation.copy_uuid)
        )) throw new Error('Receipt revision mismatch.');

        for (;;) {
            const draft = await read(meta, key, 'draft', id);
            const head = await read(meta, key, 'note', id);
            const resultHead = result.current;
            const adopted = result.outcome === 'committed' && (
                resultHead.deleted || !['keep_server', 'save_both'].includes(operation.kind)
                    ? { ...resultHead, fields: resultHead.deleted ? null : outbox.value.draft.values }
                    : head?.value
            );
            const noteRow = adopted && (!head || head.row.revision < adopted.revision)
                ? await store.seal(meta, key, 'note', id, adopted.revision, adopted) : null;
            const descendant = draft?.value.lineage && draft.value.lineage === outbox.value.draft.lineage
                || draft?.value.parent === outbox.row.revision;
            const rebased = adopted && draft && draft.row.revision !== outbox.row.revision && descendant
                ? await store.seal(meta, key, 'draft', id, draft.row.revision,
                    { ...draft.value, base: adopted }) : null;
            const ack = adopted && await store.seal(meta, key, 'ack', id, outbox.row.revision, adopted);
            const conflict = result.outcome !== 'committed' && draft
                ? await store.seal(meta, key, 'conflict', id, draft.row.revision,
                    { ...result, base: draft.value.base, server: head?.value ?? null }) : null;
            const accepted = await store.tx('readwrite', async (controls, records) => {
                const state = await store.check(controls, meta);
                const sent = await records.get([meta.vault, 'outbox', id]);
                if (!sent || sent.revision !== outbox.row.revision) return true;
                const live = await records.get([meta.vault, 'draft', id]);
                const server = await records.get([meta.vault, 'note', id]);
                if (live?.revision !== draft?.row.revision || server?.revision !== head?.row.revision) return false;
                if (noteRow) await records.put([meta.vault, 'note', id], noteRow);
                if (ack) await records.put([meta.vault, 'ack', id], ack);
                if (result.outcome === 'committed') {
                    if (live?.revision === outbox.row.revision) await records.delete([meta.vault, 'draft', id]);
                    if (rebased) await records.put([meta.vault, 'draft', id], rebased);
                    await records.delete([meta.vault, 'conflict', id]);
                } else if (conflict) {
                    await records.put([meta.vault, 'conflict', id], conflict);
                }
                await records.delete([meta.vault, 'outbox', id]);
                state.pendingVersion = crypto.randomUUID();
                await controls.put(meta.vault, state);
                return true;
            });
            if (accepted) break;
        }
        store.notify(meta.vault, 'change');
    }

    async function send(meta, key, cap, outbox) {
        if (!await claim(meta)) throw new SyncError('sync_in_another_tab', 409);
        await store.tx('readonly', async controls => {
            const state = await store.check(controls, meta);
            if (state.quiesce?.until > Date.now()) throw new SyncError('sync_paused', 503);
        });
        const auth = authorization(meta, cap);
        const body = outbox.value.body;
        const operation = JSON.parse(body);
        let receipt;
        if (cap.key_generation !== meta.keyGeneration || !cap.sync_enabled) {
            const result = await request('/api/offline/receipts/' + operation.operation_id, auth);
            receipt = result.receipt;
        } else {
            receipt = await request('/api/offline/operations', { ...auth, method: 'POST', body, terminal: true });
        }
        await accept(meta, key, outbox, receipt);
    }

    async function localDecision(meta, key, row, head, conflict, adopted = null) {
        const ack = adopted ? await store.seal(meta, key, 'ack', row.id, row.revision, adopted) : null;
        const conflictRow = conflict ? await store.seal(meta, key, 'conflict', row.id, row.revision, conflict) : null;
        return store.tx('readwrite', async (controls, records) => {
            const state = await store.check(controls, meta);
            const current = await records.get([meta.vault, 'draft', row.id]);
            const server = await records.get([meta.vault, 'note', row.id]);
            if (current?.revision !== row.revision || server?.revision !== head?.revision
                || await records.get([meta.vault, 'outbox', row.id])) return false;
            if (conflictRow) await records.put([meta.vault, 'conflict', row.id], conflictRow);
            else {
                if (ack) await records.put([meta.vault, 'ack', row.id], ack);
                await records.delete([meta.vault, 'draft', row.id]);
            }
            state.pendingVersion = crypto.randomUUID();
            await controls.put(meta.vault, state);
            return true;
        });
    }

    async function replay(meta, key, cap) {
        for (const row of await store.list(meta.vault, 'draft')) {
            const draft = await store.unseal(meta, key, row);
            if (draft.intent === 'hold') continue;
            const head = await read(meta, key, 'note', row.id);
            const current = head?.value;
            const existing = await read(meta, key, 'conflict', row.id);
            if (!existing && (same(intentVersion(draft), current) || (!current && draft.intent === 'delete'))) {
                await localDecision(meta, key, row, head?.row, null, current);
                continue;
            }
            if (existing || (current && current.revision !== draft.base?.revision && !same(current, draft.base))) {
                await localDecision(meta, key, row, head?.row, {
                    error: existing?.value.error, base: draft.base, server: current ?? null,
                });
                continue;
            }
            const outbox = await prepare(meta, key, row, draft, current);
            if (outbox) await send(meta, key, cap, outbox);
        }
    }

    async function synchronize(meta, key) {
        const cap = await checkedCapability(meta, key);
        if (cap.enrollment_status === 'revoked') throw new SyncError('enrollment_revoked', 403);
        if (cap.enrollment_status !== 'active') throw new SyncError('enrollment_pending', 409);
        const state = await store.control(meta.vault);
        if (state.signedOut) throw new SyncError('reauthenticate', 401);
        return withClaim(meta, async () => {
            for (const row of await store.list(meta.vault, 'outbox')) {
                await send(meta, key, cap, { row, value: await store.unseal(meta, key, row) });
            }
            if (cap.key_generation !== meta.keyGeneration) throw new SyncError('key_generation_changed', 409);
            if (!(cap.sync_enabled || (!state.ready && cap.enrollment_enabled))) throw new SyncError('sync_paused', 503);
            const blockers = await preflight(meta, cap, key);
            const blocked = await pull(meta, cap, key, blockers);
            if (!blocked && cap.sync_enabled) await replay(meta, key, cap);
            return blocked;
        });
    }

    async function review(meta, key, id, generation, serverRevision, kind, destination) {
        const draft = await read(meta, key, 'draft', id);
        const head = await read(meta, key, 'note', id);
        if (!draft || !head || draft.row.revision !== generation || head.row.revision !== serverRevision) {
            throw new Error('The conflict changed. Refresh the comparison.');
        }
        const cap = await checkedCapability(meta, key);
        if (!cap.sync_enabled || cap.enrollment_status !== 'active' || cap.key_generation !== meta.keyGeneration) {
            throw new SyncError('sync_paused', 503);
        }
        return withClaim(meta, async () => {
            if (destination !== undefined) draft.value.values.category_id = destination;
            const outbox = await prepare(meta, key, draft.row, draft.value, head.value, { kind, destination });
            if (!outbox) throw new Error('The conflict changed. Refresh the comparison.');
            await send(meta, key, cap, outbox);
            await pull(meta, cap, key, []);
        });
    }

    window.FlaskyOfflineSync = {
        request, capability, checkedCapability, authorization, identity, decryptFields,
        encryptFields, synchronize, read, review, SyncError,
    };
})();
