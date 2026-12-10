/* One checkpoint path for text changes, metadata, manual save, and navigation. */
(function () {
    'use strict';
    const $ = id => document.getElementById(id);
    const store = window.FlaskyOfflineStore;
    const sync = window.FlaskyOfflineSync;
    const recovery = window.FlaskyOfflineRecovery;
    const c = window.FlaskyCrypto;
    const editors = ['title', 'folder', 'icon', 'icon-color', 'properties'];
    let meta, key, editor, opened, syncing, timer, errorText = '';
    let usePin = false;
    let dirty = false;
    let editNumber = 0;
    let saving = Promise.resolve();
    let notes = new Map(), folders = new Map(), drafts = new Map(), conflicts = new Map();
    let branches = [], imports = [];
    const dialogUrls = new Set();
    const editorTab = crypto.randomUUID();
    let stagedToken = new URLSearchParams(location.search).get('verify');
    let editMarker = Promise.resolve();

    function reason(error) {
        const labels = {
            reauthenticate: 'Sign in online to resume sync.',
            different_vault: 'Sign in to this vault to resume sync.',
            sync_paused: 'Sync is paused.',
            enrollment_revoked: 'This browser’s enrollment was revoked. Local recovery is available.',
            enrollment_pending: 'Enrollment is waiting for a connection.',
            key_generation_changed: 'The vault key changed. Export pending work for recovery.',
            retention_capacity: 'Server recovery storage is full. Sync is paused.',
            history_unavailable: 'Server recovery history is temporarily unavailable.',
            snapshot_busy: 'Snapshot capacity is busy. Sync will retry.',
            snapshot_too_large: 'The vault exceeds the offline snapshot limit.',
            snapshot_superseded: 'Another tab updated the offline copy.',
            sync_in_another_tab: 'Sync is running in another tab.',
            device_storage: 'Offline downloads are paused because device storage is low.',
            destination_missing: 'Choose a folder that still exists.',
            receipt_pending: 'An earlier request is still unresolved.',
            snapshot_format: 'The offline download could not be verified.',
            database_retry: 'The server is temporarily unable to write. Sync will retry.',
        };
        return labels[error.reason] || (error.name === 'TypeError' || error.name === 'TimeoutError'
            ? 'Waiting for a connection.' : error.message);
    }

    function status() {
        let value = 'Locked';
        if (key) {
            if (dirty) value = 'Unsaved';
            else if (opened && (conflicts.has(opened.id) || opened.branch)) value = 'Needs review';
            else if (opened && drafts.has(opened.id)) {
                value = 'Saved on this device';
                if (drafts.get(opened.id).value.intent === 'hold') value += ' · Held for manual save';
            } else if (opened && notes.has(opened.id)) value = 'Synced';
            else if (meta.blocked?.length || branches.length || imports.length) value = 'Needs review';
            else value = meta.ready ? 'Ready offline' : 'Preparing offline copy';
        }
        $('status').textContent = value;
        $('sync-status').textContent = errorText;
    }

    function make(tag, text, handler) {
        const node = document.createElement(tag);
        if (text !== undefined) node.textContent = text;
        if (handler) node.addEventListener('click', handler);
        return node;
    }

    function action(text, handler) {
        const button = make('button', text, async () => {
            button.disabled = true;
            $('dialog-status').textContent = '';
            try { await handler(); }
            catch (error) { $('dialog-status').textContent = reason(error); }
            finally { button.disabled = false; }
        });
        button.type = 'button';
        return button;
    }

    function dialog(title, nodes, actions = []) {
        $('dialog-title').textContent = title;
        $('dialog-status').textContent = '';
        $('dialog-body').replaceChildren(...nodes);
        $('dialog-actions').replaceChildren(...actions, action('Close', () => $('dialog').close()));
        if (!$('dialog').open) $('dialog').showModal();
    }

    function secretField(prompt, newSecret = false) {
        const label = make('label', prompt);
        const input = make('input');
        input.type = 'password';
        input.autocomplete = newSecret ? 'new-password' : 'off';
        label.append(input);
        return { label, take: () => { const value = input.value; input.value = ''; return value; } };
    }

    function folderOptions(select, selected, placeholder) {
        const empty = make('option', placeholder);
        empty.value = '';
        select.replaceChildren(empty);
        for (const [id, folder] of folders) {
            if (folder.value.deleted) continue;
            const option = make('option', folder.value.fields.name || 'Default folder');
            option.value = id;
            select.append(option);
        }
        select.value = String(selected ?? '');
        if (!select.value) select.value = '';
    }

    const blockedNote = id => meta?.blocked?.some(item => item.kind === 'note' && item.uuid === id);

    function renderList() {
        const search = $('search').value.toLocaleLowerCase();
        const folder = $('folder-filter').value;
        const list = $('notes');
        list.replaceChildren();
        const ids = new Set([...notes.keys(), ...drafts.keys()]);
        for (const id of ids) {
            if (blockedNote(id)) continue;
            const saved = notes.get(id)?.value;
            const draft = drafts.get(id)?.value;
            const fields = draft ? draft.values : saved?.fields;
            const deleted = draft?.intent === 'delete' || Boolean(!draft && saved?.deleted);
            if (deleted ? (!$('show-deleted').checked && !conflicts.has(id))
                : !fields || (folder && String(fields.category_id) !== folder)
                    || (search && ![fields.title, fields.content].some(value => value.toLocaleLowerCase().includes(search)))) continue;
            const item = make('li');
            const button = make('button', (fields?.title || (deleted ? 'Deleted note #' + (saved?.id || '') : 'Untitled'))
                + (deleted && fields?.title ? ' · Deleted' : ''), () => navigate(id));
            if (opened?.id === id) button.setAttribute('aria-current', 'page');
            if (conflicts.has(id)) button.textContent += ' · Needs review';
            item.append(button);
            list.append(item);
        }
    }

    async function readRows(activeMeta, activeKey, type) {
        const result = new Map();
        for (const row of await store.list(activeMeta.vault, type)) {
            try {
                const value = await store.unseal(activeMeta, activeKey, row);
                result.set(row.id, { row, value });
            } catch (_) {
                errorText = 'Needs review. A local record could not be authenticated. Export recovery data to preserve it.';
                if (type === 'note' || type === 'folder') {
                    const id = 'local/' + type + '/' + row.id + '/' + row.revision;
                    try {
                        const preserved = await store.seal(activeMeta, activeKey, 'quarantine', id, row.revision, {
                            type, id: row.id, revision: row.revision,
                            iv: c.bufToBase64(row.iv.buffer), cipher: c.bufToBase64(row.cipher),
                        });
                        await store.tx('readwrite', async (controls, records) => {
                            const state = await store.check(controls, activeMeta);
                            const slot = [activeMeta.vault, 'quarantine', id];
                            if (await records.get(slot)) return;
                            await records.put(slot, preserved);
                            state.pendingVersion = crypto.randomUUID();
                            await controls.put(activeMeta.vault, state);
                        });
                    } catch (_) { /* Keep the original encrypted row available if storage is unavailable. */ }
                }
            }
        }
        return result;
    }

    async function loadRecords() {
        const activeMeta = meta, activeKey = key;
        if (!activeKey) return;
        try {
            const [state, foundNotes, foundFolders, foundDrafts, foundConflicts, foundBranches, foundImports] = await Promise.all([
                store.tx('readonly', controls => store.check(controls, activeMeta, false)),
                ...['note', 'folder', 'draft', 'conflict', 'branch', 'imported'].map(type => readRows(activeMeta, activeKey, type)),
            ]);
            if (activeKey !== key) return;
            meta = state;
            notes = foundNotes;
            folders = foundFolders;
            drafts = foundDrafts;
            conflicts = foundConflicts;
            branches = [...foundBranches.values()];
            imports = [...foundImports.values()];
            for (const blocked of state.blocked || []) {
                (blocked.kind === 'note' ? notes : folders).delete(blocked.uuid || String(blocked.id));
            }
            $('autosave').checked = meta.autosave;
            $('review-legacy').hidden = !(meta.blocked?.length || branches.length || imports.length);
            $('new').disabled = !meta.ready;
            folderOptions($('folder-filter'), $('folder-filter').value, 'All folders');
            renderList();
            $('review-note').hidden = !opened || !conflicts.has(opened.id);
            gateEditor(meta.writeGate === false || meta.quiesce?.until > Date.now());
            status();
        } catch (error) {
            if (activeKey !== key) return;
            if (error instanceof store.LockError) lockView(reason(error));
            else {
                errorText = 'Local records are temporarily unavailable. ' + reason(error);
                status();
            }
        }
    }

    function gateEditor(closed) {
        if (!opened) return;
        for (const field of editors) $(field).disabled = closed || opened.deleting;
        $('save').disabled = $('delete').disabled = closed || opened.deleting;
        editor?.getView().contentDOM.setAttribute('contenteditable', String(!closed && !opened.deleting));
    }

    function emptyNote() {
        return { title: '', content: '', properties: {}, category_id: Number($('folder-filter').value)
            || Number(folders.keys().next().value) || null, icon: null, icon_color: null };
    }

    function resolveId(id) {
        if (!id || id === '0') return null;
        if (/^\d+$/.test(id)) {
            return [...notes].find(([, record]) => record.value.id === Number(id))?.[0] || id;
        }
        return id;
    }

    function requestedNote() {
        return resolveId(new URLSearchParams(location.search).get('note') || /^\/note\/([^/]+)$/.exec(location.pathname)?.[1]);
    }

    function showEditor(id, updateHistory = false) {
        if (blockedNote(id)) {
            $('editor').hidden = true;
            opened = null;
            errorText = 'This note needs review. Pending work is available in recovery.';
            status();
            return;
        }
        const local = drafts.get(id);
        const server = notes.get(id)?.value;
        if (!local && id && !server) {
            errorText = 'This note is unavailable in the offline copy.';
            $('editor').hidden = true;
            opened = null;
            status();
            return;
        }
        if (!meta.ready && !local) {
            $('editor').hidden = true;
            opened = null;
            return;
        }
        const values = local?.value.values || server?.fields || emptyNote();
        opened = { id: id || crypto.randomUUID(), generation: local?.row.revision || null, base: local?.value.base ?? server ?? null,
            deleting: local?.value.intent === 'delete' || Boolean(!local && server?.deleted), branch: false,
            lineage: local?.value.lineage };
        dirty = false;
        $('editor').hidden = false;
        $('rendered').hidden = true;
        $('title').value = values.title;
        $('properties').value = JSON.stringify(values.properties, null, 2);
        $('icon').value = values.icon || '';
        $('icon-color').value = values.icon_color || '';
        folderOptions($('folder'), values.category_id, 'Choose a folder');
        if (editor) editor.destroy();
        editor = FlaskyEditor.create($('markdown'), { initialContent: values.content, onChange: changed, renderEmbeds: false });
        $('review-note').hidden = !conflicts.has(opened.id);
        $('history').disabled = !server;
        gateEditor(meta.writeGate === false || meta.quiesce?.until > Date.now());
        if (updateHistory) history.pushState(null, '', id ? '/note/' + id : '/notes');
        renderList();
        status();
    }

    function values() {
        const text = $('properties').value.trim();
        const properties = text ? JSON.parse(text) : {};
        if (!properties || typeof properties !== 'object' || Array.isArray(properties)) throw new Error('Properties must be a JSON object.');
        return {
            title: $('title').value, content: editor.getValue(), properties,
            category_id: Number($('folder').value) || null, icon: $('icon').value || null,
            icon_color: $('icon-color').value || null,
        };
    }

    function changed() {
        if (!key || !opened || opened.deleting) return;
        if (!dirty) editMarker = store.setDirty(meta, editorTab, true).catch(error => {
            errorText = reason(error);
            status();
        });
        dirty = true;
        editNumber += 1;
        status();
        clearTimeout(timer);
        timer = setTimeout(() => checkpoint(false), 350);
    }

    function checkpoint(manual = false, deleting = false) {
        clearTimeout(timer);
        const result = saving.then(async () => {
            if (!opened || !key || (!dirty && !deleting && (!manual || opened.generation === null))) return true;
            const target = opened, number = editNumber;
            try {
                const intent = deleting ? 'delete' : manual || meta.autosave ? 'send' : 'hold';
                if (!dirty && !deleting && manual && drafts.get(target.id)?.value.intent === 'send') {
                    scheduleSync();
                    return true;
                }
                await editMarker;
                const current = await sync.read(meta, key, 'draft', target.id);
                if (current?.row.revision === target.generation) {
                    target.base = current.value.base;
                    target.lineage = current.value.lineage;
                }
                if (!current && target.generation) {
                    const acknowledged = await sync.read(meta, key, 'ack', target.id);
                    if (acknowledged?.row.revision === target.generation) {
                        target.generation = null;
                        target.base = acknowledged.value;
                    }
                }
                const stored = await store.checkpoint(meta, key, target.id, target.generation,
                    values(), target.base, intent, target.lineage);
                if (opened === target) {
                    target.generation = stored.generation;
                    target.lineage ||= stored.generation;
                    target.branch = stored.branch;
                    if (number === editNumber) {
                        dirty = false;
                        await store.setDirty(meta, editorTab, false);
                    }
                    if (stored.branch) errorText = 'A separate version was saved because another tab edited this note.';
                    if (!stored.branch && !deleting && !/^\/note\//.test(location.pathname)) {
                        history.replaceState(null, '', '/note/' + target.id);
                    }
                }
                await loadRecords();
                if (stored.branch && !dirty) showEditor(target.id);
                if (intent !== 'hold' && !stored.branch) scheduleSync();
                return !dirty;
            } catch (error) {
                dirty = true;
                errorText = 'The edit could not be saved on this device. ' + reason(error);
                status();
                return false;
            }
        });
        saving = result;
        return result;
    }

    async function navigate(id, updateHistory = true) {
        if (!await checkpoint()) return false;
        showEditor(id, updateHistory);
        return true;
    }

    function scheduleSync() {
        if (navigator.onLine && !syncing) setTimeout(runSync, 100);
    }

    async function initializeEnrollment(cap) {
        if (cap.enrollment_status === 'unknown' && cap.enrollment_enabled && !meta.ready) {
            await sync.request('/api/offline/enrollments', {
                method: 'POST', token: cap.csrf_token,
                body: { ...sync.identity(meta), enrollment_id: meta.enrollment },
            });
        }
    }

    async function refreshWrap(cap, activeKey) {
        if (cap.key_generation !== meta.keyGeneration) return;
        await store.verify(meta, activeKey);
        meta = await store.tx('readwrite', async controls => {
            const state = await store.check(controls, meta);
            if (state.signedOut && cap.session_marker !== state.sessionMarker) state.signedOut = false;
            state.sessionMarker = cap.session_marker;
            state.salt = cap.key_salt;
            state.wrap = cap.wrapped_key;
            await controls.put(meta.vault, state);
            return state;
        });
    }

    async function runSync() {
        if (!key || syncing) return syncing;
        const activeKey = key;
        syncing = (async () => {
            try {
                const cap = await sync.checkedCapability(meta, activeKey);
                await initializeEnrollment(cap);
                // Only update the password wrap after an online password unlock.
                if (cap.session_marker !== meta.sessionMarker) {
                    await store.tx('readwrite', async controls => {
                        const state = await store.check(controls, meta);
                        state.signedOut = false;
                        state.sessionMarker = cap.session_marker;
                        await controls.put(meta.vault, state);
                    });
                }
                const blocked = await sync.synchronize(meta, activeKey);
                if (activeKey !== key) return;
                errorText = blocked ? 'Some records need review before a newer offline copy can be used.' : '';
                const previous = opened;
                await loadRecords();
                if (dirty || activeKey !== key) return;
                if (previous && !previous.branch && (
                    drafts.get(previous.id)?.row.revision !== previous.generation
                    || notes.get(previous.id)?.value.revision !== previous.base?.revision
                )) {
                    if (drafts.has(previous.id) || (notes.has(previous.id) && !notes.get(previous.id).value.deleted)) {
                        showEditor(previous.id);
                    } else if (previous.generation) {
                        showEditor(null);
                    }
                } else if (!opened && meta.ready) {
                    showEditor(requestedNote());
                }
            } catch (error) {
                if (activeKey === key) {
                    errorText = reason(error);
                    status();
                }
            } finally {
                syncing = null;
            }
        })();
        return syncing;
    }

    function lockView(message = '') {
        clearTimeout(timer);
        if (editor) editor.destroy();
        editor = opened = key = null;
        c.clearSymmetricKey();
        dirty = false;
        notes.clear(); folders.clear(); drafts.clear(); conflicts.clear();
        branches = []; imports = [];
        $('unlock').hidden = false;
        $('vault').hidden = true;
        $('editor').hidden = true;
        $('lock').hidden = true;
        $('logout').hidden = true;
        $('unlock-status').textContent = message;
        $('title').value = $('search').value = $('properties').value = $('icon').value = $('icon-color').value = '';
        $('notes').replaceChildren();
        $('rendered').replaceChildren();
        $('dialog-body').replaceChildren();
        if ($('dialog').open) $('dialog').close();
        status();
    }

    async function waitForCheckpoints() {
        for (let remaining = 20; remaining > 0; remaining -= 1) {
            const state = await store.control(meta.vault);
            if (!Object.keys(state?.editors || {}).length) return true;
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        return false;
    }

    async function lockVault(signOut = false) {
        const activeMeta = meta;
        const token = await store.quiesce(activeMeta);
        gateEditor(true);
        try {
            const saved = await checkpoint() && await waitForCheckpoints();
            if (!saved && !window.confirm('Some tabs could not save their latest edits. Explicitly discard those unsaved changes and lock the vault?')) return;
            await store.lock(activeMeta, signOut, token, !saved);
            lockView();
            if (signOut && navigator.onLine) {
                try {
                    const response = await fetch('/logout', { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
                    if (response.ok && new URL(response.url).pathname === '/login') location.assign('/login');
                } catch (_) { /* The vault remains locked and sync paused. */ }
            }
        } finally {
            await store.endQuiesce(activeMeta, token);
            if (key) await loadRecords();
        }
    }

    async function verifiedShell(meta, activeKey) {
        if (!stagedToken) return meta;
        if (meta.upgrade?.token !== stagedToken) throw new Error('The staged editor expired. Cancel and update again.');
        const build = meta.upgrade.build;
        const editorCache = await caches.open('flasky-offline-editor-' + build);
        const recoveryCache = await caches.open('flasky-offline-recovery-' + build);
        const shells = await Promise.all([editorCache.match('/offline/editor'), recoveryCache.match('/offline/recovery')]);
        if (shells.some(shell => shell?.headers.get('X-Flasky-Offline-Build') !== build)
            || typeof recovery.create !== 'function' || typeof DOMPurify.sanitize !== 'function') {
            throw new Error('The staged editor or recovery page could not be verified.');
        }
        await store.verify(meta, activeKey);
        for (const kind of ['note', 'folder', 'draft', 'branch', 'conflict', 'outbox', 'quarantine', 'imported']) {
            for (const row of await store.list(meta.vault, kind)) await store.unseal(meta, activeKey, row);
        }
        const probe = FlaskyEditor.create($('markdown'), { initialContent: '', renderEmbeds: false });
        probe.destroy();
        const active = await store.selectBuild(meta, stagedToken);
        stagedToken = null;
        history.replaceState(null, '', '/offline/editor');
        $('cancel-update').hidden = true;
        return active;
    }

    async function updateShell() {
        if (!navigator.onLine) throw new Error('A connection is required to download an editor update.');
        if (!await checkpoint()) return;
        const registration = await navigator.serviceWorker.getRegistration('/');
        if (!registration) throw new Error('Reopen the offline editor before updating.');
        await registration.update();
        const worker = registration.installing || registration.waiting || registration.active;
        if (worker.state !== 'activated') await new Promise((resolve, reject) => {
            function changed() {
                if (worker.state === 'activated') resolve();
                if (worker.state === 'redundant') reject(new Error('The editor update could not be installed.'));
            }
            worker.addEventListener('statechange', changed);
            changed();
            setTimeout(() => reject(new Error('The editor update timed out.')), 30_000);
        });
        const candidate = await new Promise((resolve, reject) => {
            const channel = new MessageChannel();
            channel.port1.onmessage = event => resolve(event.data);
            worker.postMessage('offline-build', [channel.port2]);
            setTimeout(() => reject(new Error('The staged editor did not respond.')), 5_000);
        });
        if (candidate.build === meta.build) {
            errorText = 'This browser has the current offline editor.';
            status();
            return;
        }
        if (candidate.schema !== store.SCHEMA) throw new Error('The staged editor needs a compatible storage migration.');
        const token = await store.quiesce(meta);
        try {
            if (!await checkpoint() || !await waitForCheckpoints()) throw new Error('Finish saving changes in all tabs first.');
            await store.stageBuild(meta, token, candidate.build);
        } finally {
            await store.endQuiesce(meta, token);
        }
        location.assign('/offline/editor?verify=' + token);
    }

    async function unlock(password) {
        meta = await store.control();
        if (!meta?.enabled) throw new Error('No offline vault is available. Enable offline mode in Settings while online.');
        c.setVaultScope(meta.vault);
        c.setSessionUsername(meta.username);
        const cap = await sync.capability(meta).catch(() => null);
        const live = cap?.session_eligible && cap.vault_id === meta.vault && cap.key_generation === meta.keyGeneration;
        let unlocked;
        if (usePin) {
            const binding = await c.getRememberedVault();
            if (binding !== meta.vault && !live) throw new Error('Connect and sign in to verify this saved PIN first.');
            unlocked = await c.unlockWithPin(password);
            await store.verify(meta, unlocked);
            if (binding !== meta.vault) await c.bindRememberedKey(meta.vault, meta.username);
        } else if (live) {
            try {
                unlocked = await store.passwordKey({ ...meta, salt: cap.key_salt, wrap: cap.wrapped_key }, password);
                if (!stagedToken) await refreshWrap(cap, unlocked);
            } catch (error) {
                if (cap.wrapped_key !== meta.wrap) throw error;
                unlocked = await store.passwordKey(meta, password);
            }
        } else {
            unlocked = await store.passwordKey(meta, password);
        }
        meta = await verifiedShell(meta, unlocked);
        key = unlocked;
        await loadRecords();
        if (!key) return;
        $('unlock').hidden = true;
        $('vault').hidden = false;
        $('lock').hidden = $('logout').hidden = false;
        $('unlock-status').textContent = '';
        showEditor(requestedNote());
        scheduleSync();
    }

    async function preview() {
        if (!key || !editor) return;
        if (!$('rendered').hidden) {
            $('rendered').hidden = true;
            $('rendered').replaceChildren();
            return;
        }
        const fragment = DOMPurify.sanitize(marked.parse(editor.getValue()), {
            RETURN_DOM_FRAGMENT: true, FORBID_TAGS: ['style', 'img', 'audio', 'video', 'source', 'iframe', 'object'],
            FORBID_ATTR: ['style', 'srcset'],
        });
        for (const link of fragment.querySelectorAll('a[href]')) {
            if (link.hash && link.getAttribute('href')?.startsWith('#')) continue;
            if (/^\/note\/(?:[0-9]+|[0-9a-f-]{36})$/.test(link.getAttribute('href'))) {
                link.addEventListener('click', event => { event.preventDefault(); navigate(resolveId(link.pathname.split('/').pop())); });
            } else {
                link.replaceWith(make('span', link.textContent + ' · Requires a connection'));
            }
        }
        $('rendered').replaceChildren(fragment);
        $('rendered').hidden = false;
    }

    async function onlineAuthorization() {
        if (!navigator.onLine) throw new Error('Requires a connection.');
        return sync.checkedCapability(meta, key);
    }

    async function manageFolders() {
        if (!await checkpoint()) return;
        const cap = await onlineAuthorization();
        const select = make('select');
        const target = make('label', 'Existing folder');
        target.append(select);
        folderOptions(select, null, 'Choose a folder');
        const name = make('input');
        name.type = 'text';
        name.autocomplete = 'off';
        const label = make('label', 'Folder path');
        label.append(name);
        select.onchange = () => { name.value = folders.get(select.value)?.value.fields?.name || ''; };
        async function send(path, body) {
            const result = await sync.request('/api/' + path, { method: 'POST', token: cap.csrf_token, body });
            if (!result.success) throw new Error(result.reason || 'Could not change the folder.');
            $('dialog').close();
            await runSync();
            scheduleSync();
        }
        async function encryptName(text) {
            if (!text || text.split('/').some(part => !part)) throw new Error('Enter a valid folder path.');
            const encrypted = await c.encrypt(text, key);
            if (encrypted.length > 500) throw new Error('The folder path is too long.');
            return encrypted;
        }
        dialog('Manage folders', [target, label], [
            action('Create folder', async () => {
                await send('add_category', { categoryName: await encryptName(name.value.trim()) });
            }),
            action('Rename or move', async () => {
                const original = folders.get(select.value)?.value.fields?.name;
                const replacement = name.value.trim();
                if (original === undefined) throw new Error('Choose a folder.');
                const renames = [];
                for (const [id, record] of folders) {
                    const path = record.value.fields?.name;
                    if (path === undefined) continue;
                    if (id === select.value || (original && path.startsWith(original + '/'))) {
                        renames.push({ id: Number(id), name: await encryptName(replacement + path.slice(original.length)) });
                    }
                }
                await send('rename_category', { categoryId: Number(select.value), renames });
            }),
            action('Delete folder', async () => {
                if (!select.value) throw new Error('Choose a folder.');
                if (!window.confirm('Delete this folder and move its notes to the default folder?')) return;
                await send('delete_category', { categoryId: Number(select.value) });
            }),
        ]);
    }

    const rasterMime = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

    async function attachments() {
        if (!await checkpoint()) return;
        const cap = await onlineAuthorization();
        const note = opened;
        const activeKey = key;
        const source = editor.getValue();
        const file = make('input');
        file.type = 'file';
        const label = make('label', 'Choose attachment');
        label.append(file);
        const { attachments: index } = await sync.request('/api/note-map');
        const links = [];
        for (const item of index || []) {
            let filename;
            try { filename = await c.decrypt(item.filename, activeKey); }
            catch (_) { continue; }
            if (!source.includes('[[' + filename) && !source.includes('/attachment/' + item.id + '/')) continue;
            const mime = rasterMime[filename.split('.').pop().toLowerCase()];
            links.push(action(filename, async () => {
                await onlineAuthorization();
                const response = await fetch('/attachment/' + item.id + '/encrypted', { cache: 'no-store' });
                if (!response.ok || response.headers.get('X-Encrypted') !== 'true') throw new Error('Attachment unavailable.');
                const bytes = await c.decryptBlob(await response.arrayBuffer(), activeKey);
                if (activeKey !== key) throw new Error('Vault is locked.');
                const url = URL.createObjectURL(new Blob([bytes], { type: mime || 'application/octet-stream' }));
                dialogUrls.add(url);
                const download = make('a', 'Download');
                download.href = url;
                download.download = filename;
                const nodes = [download];
                if (mime) {
                    const image = make('img');
                    image.src = url;
                    image.alt = filename;
                    nodes.push(image);
                }
                dialog(filename, nodes);
            }));
        }
        dialog('Attachments', [label, ...links], [action('Upload and insert link', async () => {
            const selection = file.files[0];
            if (!selection) throw new Error('Choose a file.');
            const filename = selection.name;
            if (/[\r\n\[\]]/.test(filename)) throw new Error('Rename the file without brackets or line breaks before uploading.');
            const form = new FormData();
            const ivAndCipher = await c.encryptBlob(await selection.arrayBuffer(), activeKey);
            form.append('file', new Blob([ivAndCipher]), 'encrypted');
            form.append('filename', await c.encrypt(filename, activeKey));
            if (activeKey !== key || note !== opened) throw new Error('Reopen the note before uploading.');
            const response = await fetch('/api/upload_attachment', {
                method: 'POST', cache: 'no-store', headers: { 'X-CSRFToken': cap.csrf_token }, body: form,
            });
            if (!response.ok) throw new Error('The attachment could not be uploaded.');
            if (activeKey !== key || note !== opened) return;
            editor.replaceRange('![[' + filename + ']]\n', editor.getCursor());
            $('dialog').close();
            await checkpoint();
        })]);
    }

    function describe(version) {
        if (!version || version.deleted) return 'Deleted';
        const data = version.fields;
        return [
            data.title, data.content, JSON.stringify(data.properties, null, 2),
            'Folder: ' + (folders.get(String(data.category_id))?.value.fields.name || data.category_id || 'Missing'),
            'Icon: ' + (data.icon || 'None'), 'Icon color: ' + (data.icon_color || 'None'),
        ].join('\n\n');
    }

    async function reviewNote() {
        if (!await checkpoint()) return;
        const id = opened.id, local = drafts.get(id);
        const server = notes.get(id)?.value;
        if (!local || !server) throw new Error('Sync to load the latest version for comparison.');
        const destination = make('select');
        const label = make('label', 'Destination for the device version');
        label.append(destination);
        folderOptions(destination, local.value.values.category_id, 'Choose a folder');
        const choose = kind => async () => {
            await sync.review(meta, key, id, local.row.revision, server.revision, kind, Number(destination.value) || null);
            await loadRecords();
            if (conflicts.has(id)) throw new Error('A newer server version or a missing folder needs review.');
            $('dialog').close();
            showEditor(id);
        };
        dialog('Review note versions', [
            make('h3', 'Base'), make('pre', describe(local.value.base)),
            make('h3', 'On this device'), make('pre', describe({ deleted: local.value.intent === 'delete', fields: local.value.values })),
            make('h3', 'On the server'), make('pre', describe(server)), label,
        ], [
            action('Keep server', choose('keep_server')),
            action('Keep device', choose(local.value.intent === 'delete'
                ? server.deleted ? 'keep_server' : 'delete' : server.deleted ? 'restore' : 'update')),
            ...(local.value.intent === 'delete' && server.deleted ? [] : [action('Save both', choose('save_both'))]),
        ]);
    }

    async function reviewLegacy(entry) {
        const cap = await sync.checkedCapability(meta, key);
        const path = '/api/offline-repair/records/' + entry.kind + '/' + entry.id;
        const raw = await sync.request(path);
        const names = entry.kind === 'folder' ? ['name'] : ['title', 'content', 'properties'];
        const nodes = [];
        const inputs = new Map();
        for (const name of names) {
            const value = raw.fields[name];
            try {
                const decrypted = name === 'properties' && (value == null || value === '' || value === '{}')
                    ? '{}' : value ? await c.decrypt(value, key) : '';
                nodes.push(make('h3', name), make('pre', decrypted));
            } catch (_) {
                const label = make('label', name + ' · Review original and enter the text to preserve');
                const input = make('textarea');
                input.rows = 4;
                input.value = typeof value === 'string' ? value : JSON.stringify(value);
                label.append(input);
                inputs.set(name, input);
                nodes.push(label);
            }
        }
        const confirmation = make('input');
        confirmation.type = 'checkbox';
        const label = make('label', 'I verified the readable text and want to encrypt this replacement.');
        label.prepend(confirmation);
        dialog('Review legacy record', [
            make('p', 'An original may contain readable text or damaged encrypted data. It will be retained in recovery history.'), ...nodes, label,
        ], [action('Save reviewed record', async () => {
            if (inputs.size && !confirmation.checked) throw new Error('Confirm the readable text before continuing.');
            const fields = Object.fromEntries(names.map(name => [name, raw.fields[name]]));
            for (const [name, input] of inputs) {
                if (name === 'properties') {
                    const value = JSON.parse(input.value);
                    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Properties must be a JSON object.');
                }
                fields[name] = await c.encrypt(input.value, key);
            }
            try {
                await sync.request(path, { method: 'POST', token: cap.csrf_token,
                    body: { ...sync.identity(meta), revision: raw.revision, confirmed: confirmation.checked,
                        fields: inputs.size ? fields : undefined } });
            } catch (error) {
                if (error.reason !== 'revision_changed') throw error;
                await reviewLegacy(entry);
                $('dialog-status').textContent = 'The server version changed. Review the current original.';
                return;
            }
            $('dialog').close();
            await runSync();
        }), action('Download original', () => downloadJson(raw.fields, 'flasky-original.json'))]);
    }

    function downloadJson(value, filename) {
        const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
        const link = make('a');
        link.href = url;
        link.download = filename;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }

    async function reviewBranch(entry) {
        const { noteId, values: fields, intent } = entry.value;
        const live = drafts.get(noteId);
        dialog('Review competing device edits', [make('pre', describe({ fields, deleted: intent === 'delete' }))], [
            action('Use this branch', async () => {
                const generation = crypto.randomUUID();
                const chosen = await store.seal(meta, key, 'draft', noteId, generation, entry.value);
                const previous = live ? await store.seal(meta, key, 'branch', generation, generation, live.value) : null;
                await store.tx('readwrite', async (controls, records) => {
                    const state = await store.check(controls, meta);
                    const draft = await records.get([meta.vault, 'draft', noteId]);
                    if (draft?.revision !== live?.row.revision || await records.get([meta.vault, 'outbox', noteId])
                        || !await records.get([meta.vault, 'branch', entry.row.id])) {
                        throw new Error('The competing edit changed. Refresh the comparison.');
                    }
                    if (previous) await records.put([meta.vault, 'branch', previous.id], previous);
                    await records.put([meta.vault, 'draft', noteId], chosen);
                    await records.delete([meta.vault, 'branch', entry.row.id]);
                    state.pendingVersion = crypto.randomUUID();
                    await controls.put(meta.vault, state);
                });
                $('dialog').close();
                await loadRecords();
                showEditor(noteId);
            }),
            action('Keep current draft', async () => {
                if (!window.confirm('Remove this competing device draft?')) return;
                await store.tx('readwrite', async (controls, records) => {
                    const state = await store.check(controls, meta);
                    const draft = await records.get([meta.vault, 'draft', noteId]);
                    if (draft?.revision !== live?.row.revision) throw new Error('The competing edit changed.');
                    await records.delete([meta.vault, 'branch', entry.row.id]);
                    state.pendingVersion = crypto.randomUUID();
                    await controls.put(meta.vault, state);
                });
                $('dialog').close();
                await loadRecords();
            }),
        ]);
    }

    async function reviewImported(entry) {
        const recovered = entry.value;
        if (recovered.opaque) {
            dialog('Unreadable recovery record', [make('p', 'This encrypted record can be preserved in another recovery archive.')]);
            return;
        }
        const draft = recovered.type === 'outbox' ? recovered.value.draft : recovered.value;
        if (!draft?.values) {
            dialog('Recovered version', [make('pre', JSON.stringify(recovered.value, null, 2))]);
            return;
        }
        dialog('Review imported edit', [make('pre', describe({ fields: draft.values, deleted: draft.intent === 'delete' }))], [
            action('Stage for review', async () => {
                if (recovered.type === 'outbox') {
                    const cap = await sync.checkedCapability(meta, key);
                    const { operation_id } = JSON.parse(recovered.value.body);
                    const receipt = await sync.request('/api/offline/receipts/' + operation_id, sync.authorization(meta, cap))
                        .catch(error => { if (error.status !== 404) throw error; return null; });
                    if (receipt?.receipt?.outcome === 'committed') {
                        throw new Error('This request already committed. Review the current server version before recovering additional edits.');
                    }
                    if (!receipt && recovered.originalKeyGeneration === meta.keyGeneration) {
                        const row = await store.seal(meta, key, 'outbox', recovered.id, recovered.revision, recovered.value);
                        await store.tx('readwrite', async (controls, records) => {
                            const state = await store.check(controls, meta);
                            const slot = [meta.vault, 'outbox', recovered.id];
                            if (await records.get(slot)) {
                                throw new Error('Finish the other pending upload before retrying this original request.');
                            }
                            await records.put(slot, row);
                            await records.delete([meta.vault, 'imported', entry.row.id]);
                            state.pendingVersion = crypto.randomUUID();
                            await controls.put(meta.vault, state);
                        });
                        await loadRecords();
                        $('dialog').close();
                        scheduleSync();
                        return;
                    }
                }
                const generation = crypto.randomUUID();
                const row = await store.seal(meta, key, 'branch', generation, generation, draft);
                await store.tx('readwrite', async (controls, records) => {
                    const state = await store.check(controls, meta);
                    await records.put([meta.vault, 'branch', generation], row);
                    await records.delete([meta.vault, 'imported', entry.row.id]);
                    state.pendingVersion = crypto.randomUUID();
                    await controls.put(meta.vault, state);
                });
                await loadRecords();
                $('dialog').close();
            }),
        ]);
    }

    async function reviewRecords() {
        if (!await checkpoint()) return;
        const entries = [
            ...(meta.blocked || []).map(entry => action('Review ' + entry.kind + ' #' + entry.id, () => reviewLegacy(entry))),
            ...branches.map(entry => action('Review device branch', () => reviewBranch(entry))),
            ...imports.map(entry => action('Review imported record', () => reviewImported(entry))),
        ];
        dialog('Needs review', entries.length ? entries : [make('p', 'There are no records waiting for review.')]);
    }

    async function historyView() {
        if (!await checkpoint()) return;
        const id = opened.id;
        const cap = await sync.checkedCapability(meta, key);
        const auth = sync.authorization(meta, cap);
        const path = '/api/offline/history/' + id;
        const list = await sync.request(path, auth);
        const server = notes.get(id)?.value;
        const openVersion = async revision => {
            const { record } = await sync.request(path + '?revision=' + revision, auth);
            const fields = await sync.decryptFields('note', record, key);
            const folderName = record.folder_name ? await c.decrypt(record.folder_name, key) : '';
            const select = make('select');
            folderOptions(select, fields.category_id, 'Choose a folder');
            const label = make('label', 'Restore to folder');
            label.append(select);
            dialog('Recovery revision ' + revision, [
                make('pre', describe({ fields })), make('p', folderName ? 'Original folder: ' + folderName : ''), label,
            ], [action('Stage restoration', async () => {
                if (!select.value) throw new Error('Choose an existing folder.');
                if (opened?.id !== id) throw new Error('Open the note before staging a restoration.');
                const recovered = { ...fields, category_id: Number(select.value) };
                const result = await store.checkpoint(meta, key, id, opened.generation, recovered, server, 'hold');
                await loadRecords();
                if (!result.branch) showEditor(id);
                $('dialog').close();
            }), action('Remove this revision', async () => {
                if (!window.confirm('Permanently remove this server recovery revision?')) return;
                await sync.request(path + '/' + revision, { ...auth, method: 'DELETE', body: { ...sync.identity(meta), confirmed: true } });
                await historyView();
            })]);
        };
        if (server) {
            const originalPath = '/api/offline-repair/originals/note/' + server.id;
            const originals = await sync.request(originalPath).catch(() => ({ revisions: [] }));
            for (const revision of originals.revisions) {
                list.revisions.push(null);
                list['original' + list.revisions.length] = { originalPath, revision };
            }
        }
        dialog('Note history', list.revisions.length ? list.revisions.map((revision, index) => {
            if (revision !== null) return action('Revision ' + revision, () => openVersion(revision));
            const original = list['original' + (index + 1)];
            return action('Download original revision ' + original.revision, async () => {
                const { record } = await sync.request(original.originalPath + '?revision=' + original.revision);
                downloadJson(record, 'flasky-original.json');
            });
        }) : [make('p', 'No recovery revisions are available.')]);
    }

    async function pendingState() {
        return store.tx('readonly', async (controls, records) => {
            const state = await store.check(controls, meta);
            const totals = await Promise.all(['draft', 'outbox', 'conflict', 'branch', 'quarantine', 'imported']
                .map(type => records.keys(store.range(meta.vault, type))));
            return { version: state.pendingVersion, count: totals.reduce((sum, items) => sum + items.length, 0) };
        });
    }

    async function finishDisable(version, discard = false) {
        if (!window.confirm('Remove the encrypted notes, offline key wrap, and pending work for this vault from this browser?')) return;
        const previous = meta;
        const token = await store.quiesce(previous);
        try {
            const saved = await checkpoint() && await waitForCheckpoints();
            if (!saved && !discard) throw new Error('A tab still has unsaved edits. Check its editor and try again.');
            await store.disable(previous, version, token, discard);
        } finally {
            await store.endQuiesce(previous, token);
        }
        lockView('Offline mode is disabled in this browser.');
        try {
            const cap = await sync.capability(previous);
            if (cap.vault_id === previous.vault && cap.session_eligible) {
                await sync.request('/api/offline/enrollments/' + previous.enrollment,
                    { method: 'DELETE', token: cap.csrf_token, body: { vault_id: previous.vault } }).catch(error => {
                    if (error.status !== 404) throw error;
                });
                await store.tx('readwrite', async controls => {
                    const state = await controls.get(previous.vault);
                    if (state?.revocation?.enrollment === previous.enrollment) await controls.delete(previous.vault);
                });
            }
        } catch (_) { /* The enrollment ID stays queued for the next online session. */ }
        if (!await store.hasEnrollment()) {
            try {
                const registrations = await navigator.serviceWorker.getRegistrations();
                for (const registration of registrations) {
                    if (registration.active?.scriptURL.endsWith('/offline/sw.js')) await registration.unregister();
                }
                const names = await caches.keys();
                for (const name of names) if (name.startsWith('flasky-offline-')) await caches.delete(name);
            } catch (_) { /* Only generic assets can remain after a failed cleanup. */ }
        }
    }

    async function disableDialog() {
        if (!await checkpoint()) return;
        const pending = await pendingState();
        const passphrase = secretField('New archive passphrase', true);
        const actions = pending.count ? [
            action('Sync pending work', async () => { await runSync(); await disableDialog(); }),
            action('Export and continue', async () => {
                const archive = await recovery.create(meta, key, passphrase.take());
                if (await recovery.deliver(archive)) await finishDisable(archive.version);
            }),
            action('Discard pending work and disable', async () => {
                const text = window.prompt('Type DISCARD to remove pending work without an encrypted archive.');
                if (text === 'DISCARD') await finishDisable(pending.version, true);
            }),
        ] : [action('Disable offline mode', () => finishDisable(pending.version))];
        dialog('Disable offline mode', [
            make('p', pending.count ? 'This browser has pending edits or recovery data. Sync or save an encrypted archive before removal.'
                : 'Remove this browser’s offline copy and revoke its enrollment?'),
            ...(pending.count ? [passphrase.label] : []),
        ], actions);
    }

    async function recoveryDialog() {
        if (!await checkpoint()) return;
        const exportPass = secretField('New archive passphrase', true);
        const importPass = secretField('Archive passphrase');
        const file = make('input');
        file.type = 'file';
        file.accept = '.flasky,application/octet-stream';
        dialog('Encrypted recovery archive', [exportPass.label, importPass.label, file], [
            action('Export archive', async () => {
                const saved = await recovery.deliver(await recovery.create(meta, key, exportPass.take()));
                $('dialog-status').textContent = saved ? 'Encrypted archive saved.' : 'Archive delivery was cancelled.';
            }),
            action('Import archive', async () => {
                const count = await recovery.restore(meta, key, importPass.take(), file.files[0]);
                $('dialog-status').textContent = 'Verified ' + count + ' recovery records.';
                await loadRecords();
                scheduleSync();
            }),
        ]);
    }

    $('unlock-form').onsubmit = async event => {
        event.preventDefault();
        const button = event.submitter;
        if (button) button.disabled = true;
        const value = $('secret').value;
        $('secret').value = '';
        try { await unlock(value); }
        catch (error) {
            c.clearSymmetricKey();
            $('unlock-status').textContent = error.name === 'OperationError' ? 'The password or PIN could not unlock this vault.' : reason(error);
        } finally { if (button) button.disabled = false; }
    };
    $('pin').onclick = () => {
        usePin = !usePin;
        $('pin').textContent = usePin ? 'Use password' : 'Use PIN';
        $('unlock-label').textContent = usePin ? 'Device PIN' : 'Vault password';
        $('secret').value = '';
        $('secret').focus();
    };
    $('new').onclick = () => navigate(null);
    $('lock').onclick = handleUi(() => lockVault());
    $('logout').onclick = handleUi(() => lockVault(true));
    $('save').onclick = () => checkpoint(true);
    $('delete').onclick = async () => {
        if (!window.confirm('Delete this note? The device will keep a recoverable copy until sync.')) return;
        if (await checkpoint(false, true)) showEditor(null, true);
    };
    $('search').oninput = $('folder-filter').onchange = $('show-deleted').onchange = renderList;
    $('sync').onclick = runSync;
    $('autosave').onchange = async () => {
        const autosave = $('autosave').checked;
        await store.tx('readwrite', async controls => {
            const state = await store.check(controls, meta);
            state.autosave = autosave;
            await controls.put(meta.vault, state);
        });
        meta = await store.control();
    };
    function handleUi(handler) {
        return () => handler().catch(error => { errorText = reason(error); status(); });
    }
    $('preview').onclick = handleUi(preview);
    $('history').onclick = handleUi(historyView);
    $('manage-folders').onclick = handleUi(manageFolders);
    $('attachments').onclick = handleUi(attachments);
    $('dialog').addEventListener('close', () => {
        for (const url of dialogUrls) URL.revokeObjectURL(url);
        dialogUrls.clear();
    });
    $('review-note').onclick = handleUi(reviewNote);
    $('review-legacy').onclick = handleUi(reviewRecords);
    $('disable').onclick = handleUi(disableDialog);
    $('update-shell').onclick = handleUi(updateShell);
    $('cancel-update').onclick = async () => {
        if (meta?.upgrade) await store.cancelBuild(meta);
        location.replace('/offline/editor');
    };
    for (const field of editors) $(field).oninput = changed;
    document.addEventListener('click', async event => {
        const link = event.target.closest('a[data-checkpoint]');
        if (!link || event.metaKey || event.ctrlKey) return;
        if (link.pathname === '/offline/recovery' && key) {
            event.preventDefault();
            await recoveryDialog();
        } else if (key || (link.dataset.online !== undefined && !navigator.onLine)) {
            event.preventDefault();
            if (link.dataset.online !== undefined && !navigator.onLine) {
                errorText = 'Requires a connection.';
                status();
            } else if (await checkpoint()) location.assign(link.href);
        }
    });
    document.addEventListener('keydown', event => {
        if (key && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
            event.preventDefault();
            checkpoint(true);
        }
    });
    window.addEventListener('popstate', async () => {
        if (key && !await navigate(requestedNote(), false) && opened) history.pushState(null, '', '/note/' + opened.id);
    });
    window.addEventListener('beforeunload', event => {
        if (dirty) { event.preventDefault(); event.returnValue = ''; }
    });
    window.addEventListener('online', scheduleSync);
    window.addEventListener('focus', () => { if (key) loadRecords().then(scheduleSync); });
    window.addEventListener('pagehide', event => { if (event.persisted && key && !dirty) lockView(); });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && key) loadRecords().then(scheduleSync);
    });
    store.listen(message => {
        if (!key || message.vault !== meta.vault) return;
        if (message.event === 'lock' || message.event === 'disable') lockView();
        else if (message.event === 'checkpoint') {
            gateEditor(true);
            checkpoint();
        }
        else loadRecords();
    });
    setInterval(() => { if (key && document.visibilityState === 'visible') scheduleSync(); }, 30_000);
    (async () => {
        meta = await store.control();
        if (!meta?.enabled) {
            $('unlock-status').textContent = 'No offline vault is available in this browser.';
            return;
        }
        c.setVaultScope(meta.vault);
        c.setSessionUsername(meta.username);
        $('pin').hidden = await c.getPersistedKeyType() !== 'pin';
        $('cancel-update').hidden = !meta.upgrade;
        if (meta.upgrade && !stagedToken) $('unlock-status').textContent = 'An editor update is staged. Cancel it to resume editing here.';
        const binding = await c.getRememberedVault();
        if (binding === meta.vault && !meta.signedOut && !meta.upgrade) {
            const remembered = await c.loadSymmetricKey();
            if (remembered) {
                await store.verify(meta, remembered);
                key = remembered;
                await loadRecords();
                if (key) {
                    $('unlock').hidden = true;
                    $('vault').hidden = false;
                    $('lock').hidden = $('logout').hidden = false;
                    showEditor(requestedNote());
                    scheduleSync();
                }
            }
        }
    })().catch(error => { $('unlock-status').textContent = reason(error); });
})();
