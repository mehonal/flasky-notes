/*
 * Requires Playwright and a disposable loopback Flask server with offline
 * enrollment and sync enabled. FLASKY_TEST_BROWSER can be chromium or firefox.
 */
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const playwright = require('playwright');

const origin = new URL(process.env.FLASKY_TEST_ORIGIN || 'http://127.0.0.1:3034');
assert(['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname), 'Use a disposable loopback server.');
const engine = process.env.FLASKY_TEST_BROWSER || 'chromium';
const password = 'browser-offline-password';
const username = 'offline' + Date.now();

async function browser(profile) {
    return playwright[engine].launchPersistentContext(profile, {
        executablePath: process.env.FLASKY_TEST_BROWSER_PATH, headless: true, acceptDownloads: true,
        args: engine === 'chromium' ? ['--no-sandbox', '--no-proxy-server'] : [],
    });
}

async function signIn(page, register) {
    await page.goto(new URL('/login', origin).href);
    await page.evaluate(async ({ password, username, register }) => {
        const c = FlaskyCrypto;
        async function send(path, data) {
            const response = await fetch('/api/auth/' + path, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
            });
            if (!response.ok) throw new Error('Test authentication failed: ' + response.status);
        }
        const salt = register ? c.generateSalt() : await c.fetchSalt(username);
        const derived = await c.deriveKeys(password, salt);
        if (register) {
            const key = await c.generateSymmetricKey();
            const recovery = await c.generateRecoveryKey();
            await send('register', {
                username, email: username + '@example.test', auth_key: derived.authKeyHex,
                encrypted_sym_key: await c.wrapSymmetricKey(key, derived.kek),
                recovery_encrypted_key: await c.wrapSymmetricKey(key, recovery.cryptoKey),
                recovery_key_hash: await c.recoveryKeyHash(recovery.keyBytes), key_salt: salt,
                encrypted_main_category: await c.encrypt('Main folder', key),
            });
        }
        await send('login', { username, auth_key: derived.authKeyHex });
        c.setSessionUsername(username);
    }, { password, username, register });
}

async function unlock(page, secret = password) {
    await page.locator('#secret').fill(secret);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
}

async function enroll(page, noteUrl) {
    await page.goto(new URL('/settings', origin).href);
    await page.locator('#unlock-password').fill(password);
    await page.locator('#unlock-btn').click();
    await page.waitForFunction(() => window.FlaskyE2EE?.isReady());
    await page.evaluate(() => FlaskyRouter.navigate('/settings'));
    await page.locator('#app-view [data-offline-settings]').click();
    await page.locator('.flasky-offline-enrollment input').fill(password);
    await page.getByRole('button', { name: 'Enable offline mode' }).click();
    const open = page.getByRole('button', { name: 'Open offline editor' });
    await open.waitFor({ timeout: 40_000 });
    if (noteUrl) await page.goto(noteUrl);
    else await open.click();
    await unlock(page);
    await page.locator('#editor').waitFor();
}

function status(page, text) {
    return page.waitForFunction(wanted => document.getElementById('status').textContent.includes(wanted), text);
}

async function titlesOnServer(page) {
    return page.evaluate(async password => {
        const cap = await FlaskyOfflineSync.capability();
        const key = await FlaskyCrypto.unwrapSymmetricKey(
            cap.wrapped_key, (await FlaskyCrypto.deriveKeys(password, cap.key_salt)).kek,
        );
        const notes = await (await fetch('/api/get_all_notes', { cache: 'no-store' })).json();
        return Promise.all(notes.map(note => FlaskyCrypto.decrypt(note.title, key)));
    }, password);
}

async function smoke(profile, otherProfile) {
    let context = await browser(profile), other;
    let page = context.pages()[0];
    try {
        await signIn(page, true);
        await enroll(page);
        await context.setOffline(true);
        await page.locator('#title').fill('offline title canary');
        await page.locator('.cm-content').fill('offline body canary');
        await status(page, 'Held for manual save');
        const url = page.url();
        assert.match(url, /\/note\/[0-9a-f-]{36}$/);
        assert.equal(await page.evaluate(() => sessionStorage.getItem('flasky_sym_key')), null);
        const persisted = await page.evaluate(async () => {
            const state = await FlaskyOfflineStore.control();
            const rows = await FlaskyOfflineStore.list(state.vault, 'draft');
            return { plain: JSON.stringify(rows), count: rows.length, hasCipher: rows[0].cipher.byteLength > 16 };
        });
        assert.equal(persisted.count, 1);
        assert(persisted.hasCipher && !persisted.plain.includes('canary'));
        console.log('Committed an encrypted device draft with autosave off.');

        await context.close();
        context = await browser(profile);
        await context.addInitScript(() => sessionStorage.setItem('flasky_sym_key', 'obsolete-test-entry'));
        await context.setOffline(true);
        page = context.pages()[0];
        await page.goto(url);
        assert.equal(await page.locator('#status').textContent(), 'Locked');
        assert.equal(await page.evaluate(() => sessionStorage.getItem('flasky_sym_key')), null);
        await unlock(page, 'incorrect password');
        await page.waitForFunction(() => document.getElementById('unlock-status').textContent.includes('could not unlock'));
        await unlock(page);
        await page.locator('#editor').waitFor();
        assert.equal(await page.locator('#title').inputValue(), 'offline title canary');
        assert.equal(await page.locator('.cm-content').textContent(), 'offline body canary');
        await status(page, 'Held for manual save');
        await context.setOffline(false);
        await page.getByRole('button', { name: 'Sync now' }).click();
        await status(page, 'Held for manual save');
        assert.deepEqual(await titlesOnServer(page), []);
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await status(page, 'Synced');
        assert.deepEqual(await titlesOnServer(page), ['offline title canary']);
        console.log('Reopened a UUID deep link offline, rejected a wrong password, and synced after manual save.');

        await page.getByRole('button', { name: 'Manage folders' }).click();
        await page.getByLabel('Folder path').fill('Review folder');
        await page.getByRole('button', { name: 'Create folder' }).click();
        await page.locator('#folder option').filter({ hasText: 'Review folder' }).waitFor({ state: 'attached' });
        await context.setOffline(true);
        await page.locator('#folder').selectOption({ label: 'Review folder' });
        await page.locator('#icon').fill('file-text');
        await page.locator('#icon-color').fill('#234e44');
        await page.getByText('Note properties', { exact: true }).click();
        await page.locator('#properties').fill('{"status":"open","tags":["offline","review"]}');
        await page.locator('.cm-content').fill('offline body canary\n![[keep-original.png]]');
        await status(page, 'Held for manual save');
        await page.getByRole('button', { name: 'Attachments', exact: true }).click();
        await page.getByText('Requires a connection.', { exact: true }).waitFor();
        await page.locator('#search').fill('canary');
        await page.locator('#notes').getByRole('button', { name: 'offline title canary' }).waitFor();
        await context.setOffline(false);
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await status(page, 'Synced');
        assert.equal(await page.locator('#icon').inputValue(), 'file-text');
        assert.equal(await page.locator('#icon-color').inputValue(), '#234e44');
        assert.match(await page.locator('.cm-content').textContent(), /keep-original\.png/);
        console.log('Searched and edited folder, icon, properties, and attachment links while offline.');

        other = await browser(otherProfile);
        const second = other.pages()[0];
        await signIn(second, false);
        await enroll(second, url);
        await context.setOffline(true);
        await page.locator('#title').fill('Device version');
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await status(page, 'Saved on this device');
        await second.locator('#title').fill('Server version');
        await second.getByRole('button', { name: 'Save', exact: true }).click();
        await status(second, 'Synced');
        await context.setOffline(false);
        await page.getByRole('button', { name: 'Sync now' }).click();
        await status(page, 'Needs review');
        await page.getByRole('button', { name: 'Review versions' }).click();
        await page.getByRole('dialog').getByText('Server version', { exact: false }).waitFor();
        await page.getByRole('button', { name: 'Save both' }).click();
        await page.getByRole('dialog').waitFor({ state: 'hidden' });
        assert.deepEqual((await titlesOnServer(page)).sort(), ['Device version', 'Server version']);
        console.log('Kept both divergent versions across two browser profiles.');

        let received;
        const lost = new Promise(resolve => { received = resolve; });
        await context.route('**/api/offline/operations', async route => {
            const committed = await route.fetch();
            const uploaded = { body: route.request().postData(), status: committed.status() };
            await route.abort();
            received(uploaded);
        });
        await page.getByRole('button', { name: 'New note' }).click();
        await page.locator('#title').fill('Committed before lost reply');
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        const upload = await lost;
        assert.equal(upload.status, 201);
        const { operation_id, note_uuid } = JSON.parse(upload.body);
        await context.close();

        context = await browser(profile);
        page = context.pages()[0];
        let retried;
        await context.route('**/api/offline/operations', async route => {
            retried = route.request().postData();
            await route.continue();
        });
        await page.goto(new URL('/note/' + note_uuid, origin).href);
        await unlock(page);
        await status(page, 'Synced');
        assert.equal(retried, upload.body);
        const receipt = await page.evaluate(async id => {
            const meta = await FlaskyOfflineStore.control();
            return FlaskyOfflineSync.request('/api/offline/receipts/' + id, { enrollment: meta.enrollment });
        }, operation_id);
        assert.equal(receipt.receipt.current.uuid, note_uuid);
        assert.deepEqual((await titlesOnServer(page)).sort(), ['Committed before lost reply', 'Device version', 'Server version']);
        console.log('Retried exact operation bytes after a committed reply was lost, with one server copy.');

        const tab = await context.newPage();
        await tab.goto(page.url());
        await unlock(tab);
        await status(tab, 'Synced');
        await context.setOffline(true);
        await page.locator('#title').fill('Tab one draft');
        await status(page, 'Held for manual save');
        await tab.locator('#title').fill('Tab two draft');
        await tab.waitForFunction(async () => {
            const meta = await FlaskyOfflineStore.control();
            return (await FlaskyOfflineStore.list(meta.vault, 'branch')).length === 1;
        });
        await page.getByRole('button', { name: 'Sign out' }).click();
        await status(tab, 'Locked');
        await status(page, 'Locked');
        await unlock(page);
        const archive = await page.evaluate(async password => {
            const meta = await FlaskyOfflineStore.control();
            const key = await FlaskyOfflineStore.passwordKey(meta, password);
            const archive = await FlaskyOfflineRecovery.create(meta, key, 'archive-verified-test');
            const bytes = await archive.blob.text();
            if (bytes.includes('Tab one draft') || bytes.includes('Tab two draft')) throw new Error('Archive leaked a draft.');
            try {
                await FlaskyOfflineRecovery.restore(meta, key, 'incorrect archive password', archive.blob);
                throw new Error('A wrong archive password succeeded.');
            } catch (error) {
                if (error.name !== 'OperationError') throw error;
            }
            return FlaskyOfflineRecovery.restore(meta, key, 'archive-verified-test', archive.blob);
        }, password);
        assert.equal(archive, 2);
        console.log('Preserved competing tab drafts through sign-out and authenticated archive recovery.');
    } catch (error) {
        console.error(page.url());
        console.error((await page.locator('body').innerText()).slice(0, 1000));
        throw error;
    } finally {
        await context.close();
        if (other) await other.close();
    }
}

(async () => {
    const root = await mkdtemp(join(tmpdir(), 'flasky-profile-'));
    try { await smoke(join(root, 'first'), join(root, 'second')); }
    finally { await rm(root, { force: true, recursive: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
