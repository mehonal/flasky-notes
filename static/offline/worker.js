'use strict';

const cacheName = build => 'flasky-offline-editor-' + build;
const recoveryCache = build => 'flasky-offline-recovery-' + build;
const recoveryAssets = new Set([
    '/offline/recovery', '/static/offline/editor.css', '/static/offline/store.js',
    '/static/offline/recovery.js', '/static/js/crypto.js'
]);

self.addEventListener('install', event => {
    event.waitUntil((async () => {
        if (self.navigator.storage?.estimate) {
            const { usage, quota } = await self.navigator.storage.estimate();
            const candidateBytes = Object.entries(ASSETS).reduce((total, [path, asset]) =>
                total + asset.bytes * (recoveryAssets.has(path) ? 2 : 1), 0);
            if (quota && usage + candidateBytes > quota * 0.8) throw new Error('Offline asset staging is paused because device storage is low.');
        }
        const cache = await caches.open(cacheName(BUILD));
        const recovery = await caches.open(recoveryCache(BUILD));
        try {
            for (const [path, expected] of Object.entries(ASSETS)) {
                const url = new URL(path, self.location.origin);
                const response = await fetch(url, { credentials: 'omit', cache: 'reload', redirect: 'error' });
                if (!response.ok || response.url !== url.href || response.type !== 'basic'
                    || !response.headers.get('Content-Type')?.startsWith(expected.type)
                    || response.headers.get('X-Flasky-Offline-Build') !== BUILD) {
                    throw new Error('Offline asset is unavailable.');
                }
                const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', await response.clone().arrayBuffer()));
                const actual = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
                if (actual !== expected.sha256) throw new Error('Offline asset integrity check failed.');
                if (recoveryAssets.has(path)) await recovery.put(url, response.clone());
                await cache.put(url, response);
            }
            await self.skipWaiting();
        } catch (error) {
            await caches.delete(cacheName(BUILD));
            await caches.delete(recoveryCache(BUILD));
            throw error;
        }
    })());
});

self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('message', event => {
    if (event.data === 'offline-build' && event.ports[0]) {
        event.ports[0].postMessage({ build: BUILD, schema: 1 });
    }
});

function selectSignedInAccount(vault) {
    return new Promise((resolve, reject) => {
        const opening = indexedDB.open('flasky-offline');
        opening.onupgradeneeded = () => opening.transaction.abort();
        opening.onerror = resolve;
        opening.onsuccess = () => {
            const db = opening.result;
            if (!db.objectStoreNames.contains('control')) {
                db.close();
                resolve();
                return;
            }
            const tx = db.transaction('control', 'readwrite');
            const control = tx.objectStore('control');
            const active = control.get('active-vault');
            active.onsuccess = () => {
                if (!active.result || active.result === vault) return;
                const previous = control.get(active.result);
                previous.onsuccess = () => {
                    if (previous.result?.enabled) {
                        previous.result.epoch += 1;
                        previous.result.signedOut = true;
                        control.put(previous.result, active.result);
                    }
                    control.delete('active-vault');
                };
            };
            tx.oncomplete = () => {
                db.close();
                if (active.result && active.result !== vault) {
                    const channel = new BroadcastChannel('flasky-offline');
                    channel.postMessage({ vault: active.result, event: 'lock' });
                    channel.close();
                }
                resolve();
            };
            tx.onabort = () => { db.close(); reject(tx.error); };
        };
    });
}

self.addEventListener('message', event => {
    if (event.data?.type === 'signed-in-vault'
        && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(event.data.vault)) {
        event.waitUntil(selectSignedInAccount(event.data.vault));
    }
});

function selectedState() {
    return new Promise(resolve => {
        const request = indexedDB.open('flasky-offline');
        request.onupgradeneeded = () => request.transaction.abort();
        request.onerror = () => resolve(null);
        request.onsuccess = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains('control')) {
                db.close();
                resolve(null);
                return;
            }
            const tx = db.transaction('control');
            const control = tx.objectStore('control');
            const active = control.get('active-vault');
            active.onsuccess = () => {
                if (!active.result) return resolve(null);
                const enrollment = control.get(active.result);
                enrollment.onsuccess = () => resolve(enrollment.result?.enabled ? enrollment.result : null);
                enrollment.onerror = () => resolve(null);
            };
            active.onerror = () => resolve(null);
            tx.oncomplete = () => db.close();
            tx.onabort = () => { db.close(); resolve(null); };
        };
    });
}

const noteRoute = /^(?:\/|\/notes|\/note\/(?:\d+|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}))$/;
const shellRoute = path => path === '/offline/editor' || path === '/offline/recovery';

function buildFor(state, url) {
    if (url.pathname === '/offline/editor' && state.upgrade?.until > Date.now()
        && state.upgrade.token === url.searchParams.get('verify')) return state.upgrade.build;
    return state.build;
}

async function shell(state, url, recovery) {
    const build = buildFor(state, url);
    const cache = await caches.open(recovery ? recoveryCache(build) : cacheName(build));
    return cache.match(recovery ? '/offline/recovery' : '/offline/editor');
}

async function navigate(request, url) {
    const state = await selectedState();
    if (state && shellRoute(url.pathname)) {
        const cached = await shell(state, url, url.pathname === '/offline/recovery');
        if (cached) return cached;
    }
    try {
        const response = await fetch(request, { cache: 'no-store' });
        if (state && !response.redirected && response.ok && response.headers.has('X-Flasky-Offline-Build')) {
            return await shell(state, url, false) || response;
        }
        return response;
    } catch (error) {
        if (state) return await shell(state, url, url.pathname === '/offline/recovery') || Response.error();
        return Response.error();
    }
}

async function subresource(request) {
    const state = await selectedState();
    const referrer = request.referrer.startsWith(self.location.origin + '/') ? new URL(request.referrer) : null;
    if (state && referrer && (shellRoute(referrer.pathname) || noteRoute.test(referrer.pathname))) {
        const build = buildFor(state, referrer);
        const cache = await caches.open(referrer.pathname === '/offline/recovery' ? recoveryCache(build) : cacheName(build));
        const cached = await cache.match(request);
        if (cached) return cached;
    }
    return fetch(request);
}

self.addEventListener('fetch', event => {
    const { request } = event;
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.origin !== self.location.origin) return;
    if (request.mode === 'navigate' && (noteRoute.test(url.pathname) || shellRoute(url.pathname))) {
        event.respondWith(navigate(request, url));
    } else if (!url.search && Object.hasOwn(ASSETS, url.pathname)) {
        event.respondWith(subresource(request));
    }
});
