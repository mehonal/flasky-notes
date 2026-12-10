/* An account switch on the signed-in shell locks the previous offline vault. */
(function () {
    'use strict';
    const vault = document.body.dataset.vault;
    if (vault) navigator.serviceWorker?.controller?.postMessage({ type: 'signed-in-vault', vault });
})();
