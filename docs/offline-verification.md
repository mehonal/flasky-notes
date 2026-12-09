# Offline mode verification

Implementation started from v3 commit `64c682b` and follows [PR #3](https://github.com/mehonal/flasky-notes/pull/3).

## Executed checks

- All 265 pytest tests passed. The suite covers migration from a populated v3 SQLite database, legacy write compatibility, preserved ciphertext and dates, exact paged snapshots, capacity failures, repair originals, history restoration, stable receipts, and SQLite ID allocation.
- File-backed SQLite tests use independent connections to verify both commit orders for enrollment revocation and an in-flight upload.
- The Chromium browser suite uses real IndexedDB, Web Crypto, and a service worker. It covers password unlock after offline restart, removal of an obsolete session-storage key, manual-save holds, durable UUIDs, offline search and metadata editing, two-profile conflict review, exact retry after a committed reply is lost, competing tab drafts, and encrypted archive verification.
- A separate Chromium run verified encrypted attachment upload and download, cancellation before opt-out, explicit local discard, and queued enrollment revocation after reconnect.
- Firefox ESR was tested with a persistent profile and the Flask server stopped during restart. The browser opened an offline UUID link, rejected a wrong PIN, unlocked with the saved PIN, recovered title and Markdown, and uploaded only after manual save on reconnect.
- A same-schema Chromium update rehearsal staged a new build while the old build remained selected, verified a failed unlock kept the old selection, and recovered drafts made before and after the switch after removal of the selected editor cache.

## Repeat the automated checks

Run `python -m pytest -q`. For the browser suite, start a disposable Flask server on a trusted loopback origin with `OFFLINE_ENROLLMENT=1`, `OFFLINE_SYNC=1`, and a separate test history key. With Playwright on the Node module path, run `node tests/browser/offline-smoke.cjs`. Set `FLASKY_TEST_ORIGIN` for a different loopback port and `FLASKY_TEST_BROWSER=firefox` to use Playwright Firefox.

Enrollment and sync default to disabled. The full [release matrix](offline-mode.md#release-verification) remains the cohort rollout gate, including browser crash/session restoration, quota and encryption fault injection, and equivalent races for any additional deployment database.
