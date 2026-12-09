/**
 * Flasky Notes — AI chat view module.
 *
 * Reads conversation data from the #ai-view-data JSON block injected by the
 * fragment template. Document-level listeners are tracked for removal in
 * destroy().
 */
(function () {
    'use strict';

    var _root = null;
    var _bound = [];
    var _docBound = [];
    var _currentAbortController = null;

    function bind(el, ev, fn) { if (!el) return; el.addEventListener(ev, fn); _bound.push([el, ev, fn]); }
    function bindDoc(el, ev, fn) { el.addEventListener(ev, fn); _docBound.push([el, ev, fn]); }
    function unbindAll() {
        _bound.forEach(function (b) { b[0].removeEventListener(b[1], b[2]); });
        _docBound.forEach(function (b) { b[0].removeEventListener(b[1], b[2]); });
        _bound = []; _docBound = [];
    }

    function init(container) {
        _root = container.querySelector('#ai-root');
        if (!_root) return;

        // If AI is disabled, the template renders only a settings link; nothing to wire.
        var dataEl = container.querySelector('#ai-view-data');
        if (!dataEl) return;
        var data = JSON.parse(dataEl.textContent);

        var conversationId = data.conversationId;
        var currentConvData = data.currentConvData;
        var conversations = data.conversations;
        var isStreaming = false;
        var isEncrypted = false;
        var localMessages = [];

        var messagesEl = document.getElementById('ai-messages');
        var inputEl = document.getElementById('ai-input');
        var sendBtn = document.getElementById('ai-send-btn');
        var stopBtn = document.getElementById('ai-stop-btn');
        var newChatBtn = document.getElementById('ai-new-chat-btn');
        var convListEl = document.getElementById('ai-conversation-list');
        var searchInputEl = document.getElementById('ai-conversation-search-input');
        var decryptedTitles = {};
        var emptyState = document.getElementById('ai-empty-state');
        var toolbarTitle = document.getElementById('ai-toolbar-title');
        var statusText = document.getElementById('ai-status-text');
        var modelSelect = document.getElementById('ai-model-select');

        var sidebar = document.getElementById('ai-sidebar');
        var backdrop = document.getElementById('ai-sidebar-backdrop');
        var panel = document.getElementById('ai-right-panel');
        var panelConvSection = document.getElementById('ai-panel-conversation');
        var panelConvTitle = document.getElementById('ai-panel-conv-title');
        var panelConvCount = document.getElementById('ai-panel-conv-count');
        var panelDeleteBtn = document.getElementById('ai-panel-delete-btn');
        var panelModelName = document.getElementById('ai-panel-model-name');
        var panelConvCreated = document.getElementById('ai-panel-conv-created');
        var panelConvSize = document.getElementById('ai-panel-conv-size');
        var panelExportBtn = document.getElementById('ai-panel-export-btn');
        var panelRenameBtn = document.getElementById('ai-panel-rename-btn');

        function getCSRFToken() {
            var cookie = document.cookie.split('; ').find(function (c) { return c.startsWith('X-CSRF-Token='); });
            return cookie ? cookie.split('=')[1] : '';
        }

        function initE2EE() {
            return FlaskyE2EE.init().then(function (ready) {
                if (!ready) return false;
                isEncrypted = true;
                return true;
            });
        }
        async function encryptIfNeeded(plaintext) { return isEncrypted ? await FlaskyE2EE.encryptField(plaintext) : plaintext; }
        async function decryptIfNeeded(ciphertext) { return isEncrypted ? await FlaskyE2EE.decryptField(ciphertext) : ciphertext; }
        function revealContent() { if (window.FlaskyE2EE) { FlaskyE2EE.revealContent(); _root.removeAttribute('data-encrypted'); } }

        function isMobile() { return window.innerWidth <= 768; }
        function openSidebar() { sidebar.classList.remove('collapsed'); if (isMobile()) backdrop.classList.add('visible'); }
        function closeSidebar() { sidebar.classList.add('collapsed'); backdrop.classList.remove('visible'); }
        function toggleSidebar() { if (sidebar.classList.contains('collapsed')) openSidebar(); else closeSidebar(); }

        bind(document.getElementById('ai-toggle-sidebar'), 'click', toggleSidebar);
        bind(document.getElementById('ai-close-sidebar-btn'), 'click', closeSidebar);
        bind(backdrop, 'click', closeSidebar);
        if (isMobile()) sidebar.classList.add('collapsed');

        function togglePanel() { panel.classList.toggle('collapsed'); }
        bind(document.getElementById('ai-toggle-panel'), 'click', togglePanel);
        var closePanelBtn = document.getElementById('ai-close-panel-btn');
        if (closePanelBtn) bind(closePanelBtn, 'click', function () { panel.classList.add('collapsed'); });

        // Dark mode
        var toggleDark = document.getElementById('ai-toggle-dark');
        var themeIcon = document.getElementById('ai-theme-icon');
        bind(toggleDark, 'click', function () {
            var html = document.documentElement;
            var isDark = html.getAttribute('data-theme') === 'dark';
            var newDark = !isDark;
            html.setAttribute('data-theme', newDark ? 'dark' : 'light');
            var darkCSS = document.getElementById('hljs-dark');
            var lightCSS = document.getElementById('hljs-light');
            if (darkCSS && lightCSS) { darkCSS.disabled = !newDark; lightCSS.disabled = newDark; }
            if (themeIcon) themeIcon.innerHTML = newDark
                ? '<circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/>'
                : '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>';
            fetch('/api/save_dark_mode/' + (newDark ? 1 : 0), { headers: { 'X-CSRFToken': getCSRFToken() } });
        });

        bind(modelSelect, 'change', function () {
            var newModel = modelSelect.value;
            panelModelName.textContent = newModel;
            fetch('/ai/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRFToken': getCSRFToken() }, body: JSON.stringify({ model: newModel }) }).catch(function () {});
        });

        bindDoc(document, 'keydown', function (e) {
            if (e.ctrlKey && e.key === 'b') { e.preventDefault(); toggleSidebar(); }
            if (e.ctrlKey && e.shiftKey && e.key === 'N') { e.preventDefault(); newChatBtn.click(); }
            if (e.key === 'Escape') {
                if (!sidebar.classList.contains('collapsed')) closeSidebar();
                else if (!panel.classList.contains('collapsed')) panel.classList.add('collapsed');
            }
        });

        function renderConversationList(convData) {
            var query = (searchInputEl && searchInputEl.value ? searchInputEl.value : '').trim().toLowerCase();
            convListEl.innerHTML = '';
            convListEl.classList.remove('ai-list-empty');
            convData.forEach(function (c) {
                var decryptedTitle = decryptedTitles[c.id] || 'Untitled';
                if (query && decryptedTitle.toLowerCase().indexOf(query) === -1) return;
                var div = document.createElement('div');
                div.className = 'ai-conversation-item' + (c.id === conversationId ? ' active' : '');
                div.dataset.id = c.id;
                var titleSpan = document.createElement('span');
                titleSpan.className = 'ai-conversation-title';
                var displayTitle = c.title || 'Untitled';
                decryptIfNeeded(displayTitle).then(function (dec) {
                    decryptedTitles[c.id] = dec;
                    var newQuery = (searchInputEl && searchInputEl.value ? searchInputEl.value : '').trim().toLowerCase();
                    if (newQuery && dec.toLowerCase().indexOf(newQuery) === -1) { div.remove(); return; }
                    titleSpan.textContent = dec;
                });
                div.appendChild(titleSpan);
                var del = document.createElement('button');
                del.className = 'ai-conversation-delete'; del.title = 'Delete';
                del.innerHTML = '<svg viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
                del.addEventListener('click', function (e) {
                    e.stopPropagation();
                    if (confirm('Delete this conversation?')) {
                        fetch('/ai/api/conversations/' + c.id, { method: 'DELETE', headers: { 'X-CSRFToken': getCSRFToken() } }).then(function () {
                            loadConversations();
                            if (conversationId === c.id) { conversationId = null; currentConvData = null; localMessages = []; clearMessages(); updatePanel(); }
                        });
                    }
                });
                var rename = document.createElement('button');
                rename.className = 'ai-conversation-rename'; rename.title = 'Rename';
                rename.innerHTML = '<svg viewBox="0 0 24 24"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>';
                rename.addEventListener('click', function (e) { e.stopPropagation(); decryptIfNeeded(c.title || 'Untitled').then(function (dec) { promptRename(c.id, dec); }); });
                div.appendChild(rename); div.appendChild(del);
                div.addEventListener('click', function () {
                    conversationId = c.id; currentConvData = c; loadMessages(c.id); loadConversations(); updateVaultChip(); updateWebSearchChip(); updatePanel();
                    if (isMobile()) closeSidebar();
                });
                titleSpan.addEventListener('dblclick', function (e) { e.stopPropagation(); e.preventDefault(); decryptIfNeeded(c.title || 'Untitled').then(function (dec) { promptRename(c.id, dec); }); });
                convListEl.appendChild(div);
            });
            if (query && !convListEl.children.length) {
                convListEl.classList.add('ai-list-empty');
                convListEl.textContent = 'No chats match your search.';
            }
        }

        function loadConversations() {
            fetch('/ai/api/conversations', { headers: { 'X-CSRFToken': getCSRFToken() } }).then(function (r) { return r.json(); }).then(function (convData) { conversations = convData; renderConversationList(convData); });
        }

        if (searchInputEl) {
            bind(searchInputEl, 'input', function () {
                if (Array.isArray(conversations)) renderConversationList(conversations);
            });
        }

        function promptRename(convId, currentTitle) {
            var newTitle = prompt('Rename conversation:', currentTitle);
            if (newTitle === null || !newTitle.trim()) return;
            newTitle = newTitle.trim();
            encryptIfNeeded(newTitle).then(function (enc) { doRename(convId, enc); });
        }
        function doRename(convId, title) {
            fetch('/ai/api/conversations/' + convId + '/rename', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-CSRFToken': getCSRFToken() }, body: JSON.stringify({ title: title }) }).then(function (r) { return r.json(); }).then(function (data) {
                if (data.error) { alert(data.error); return; }
                loadConversations();
                if (conversationId === convId) { currentConvData = data; updatePanel(); }
            });
        }

        bindDoc(document, 'flasky:research-to-chat', async function (e) {
            var detail = e.detail || {};
            var title = (detail.title || 'AI Research').substring(0, 100);
            var messages = Array.isArray(detail.messages) ? detail.messages : [];
            if (!messages.length) return;
            try {
                var payloadTitle = title;
                if (isEncrypted) payloadTitle = await encryptIfNeeded(title);
                var payloadMessages = [];
                for (var i = 0; i < messages.length; i++) {
                    var content = messages[i].content || '';
                    payloadMessages.push({ role: messages[i].role, content: isEncrypted ? await encryptIfNeeded(content) : content });
                }
                var r = await fetch('/ai/api/research/conversation', {
                    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRFToken': getCSRFToken() },
                    body: JSON.stringify({ title: payloadTitle, messages: payloadMessages })
                });
                var data = await r.json();
                if (!r.ok || data.error) { alert(data.error || 'Failed to create chat.'); return; }
                conversationId = data.id; currentConvData = data;
                loadMessages(data.id);
                loadConversations();
                updatePanel();
                var toast = document.createElement('div');
                toast.className = 'ai-toast'; toast.textContent = 'Research saved as chat.';
                document.body.appendChild(toast);
                setTimeout(function () { toast.style.opacity = '0'; toast.style.transition = 'opacity 0.3s'; setTimeout(function () { toast.remove(); }, 300); }, 5000);
            } catch (err) {
                alert('Failed to create chat.');
            }
        });

        function clearMessages() {
            messagesEl.innerHTML = ''; localMessages = [];
            var empty = document.createElement('div');
            empty.className = 'ai-empty-state'; empty.id = 'ai-empty-state';
            empty.innerHTML = '<div class="ai-empty-state-icon"><svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></div><div class="ai-empty-state-title">Start a conversation</div><div class="ai-empty-state-subtitle">Type a message below to begin chatting with AI.</div>';
            messagesEl.appendChild(empty); emptyState = empty;
        }

        function escapeHtml(text) { var d = document.createElement('div'); d.textContent = text; return d.innerHTML; }

        var SANITIZE_CONFIG = { ALLOWED_TAGS: ['p','br','strong','em','a','code','pre','ul','ol','li','h1','h2','h3','h4','h5','h6','blockquote','table','thead','tbody','tr','th','td','hr','img','del','s','sup','sub'], ALLOWED_ATTR: ['href','src','alt','title','class','id','target','rel'], ALLOW_DATA_ATTR: false };
        function renderMarkdown(text) { try { return DOMPurify.sanitize(marked(text), SANITIZE_CONFIG); } catch (e) { return escapeHtml(text); } }

        var COPY_ICON = '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
        var REGEN_ICON = '<svg viewBox="0 0 24 24"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>';
        var SPEAK_ICON = (window.FlaskyTTS && FlaskyTTS.SPEAKER_SVG) || '<svg viewBox="0 0 24 24"><path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';

        function addSpeakButton(actions, getContent) {
            if (!window.FlaskyTTS || !FlaskyTTS.isSupported()) return;
            var btn = document.createElement('button');
            btn.className = 'ai-message-action-btn'; btn.title = 'Speak message';
            btn.setAttribute('aria-label', 'Speak message');
            btn.innerHTML = SPEAK_ICON;
            btn.addEventListener('click', function () {
                var text = getContent();
                if (!text) return;
                if (FlaskyTTS.isSpeaking()) { FlaskyTTS.stop(); return; }
                FlaskyTTS.speak(text, { title: 'AI message' });
            });
            actions.appendChild(btn);
        }

        function addCopyButtons(c) {
            c.querySelectorAll('pre').forEach(function (pre) {
                if (pre.querySelector('.ai-code-copy-btn')) return;
                var btn = document.createElement('button');
                btn.className = 'ai-code-copy-btn'; btn.title = 'Copy code'; btn.setAttribute('aria-label', 'Copy code');
                btn.innerHTML = COPY_ICON;
                btn.addEventListener('click', function (e) {
                    e.preventDefault();
                    var code = pre.querySelector('code'); var text = code ? code.textContent : pre.textContent;
                    navigator.clipboard.writeText(text).then(function () {
                        btn.classList.add('copied'); btn.innerHTML = '<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>';
                        setTimeout(function () { btn.classList.remove('copied'); btn.innerHTML = COPY_ICON; }, 2000);
                    });
                });
                pre.style.position = 'relative'; pre.appendChild(btn);
            });
        }

        function addMessageBubble(role, content, doRender, messageId) {
            if (emptyState && emptyState.parentNode) emptyState.remove();
            var wrapper = document.createElement('div');
            wrapper.className = 'ai-message ai-message-' + role;
            if (messageId) wrapper.dataset.messageId = messageId;
            var avatar = document.createElement('div'); avatar.className = 'ai-message-avatar'; avatar.textContent = role === 'user' ? 'U' : 'AI'; wrapper.appendChild(avatar);
            var contentDiv = document.createElement('div'); contentDiv.className = 'ai-message-content';
            if (role === 'assistant' && doRender !== false) {
                contentDiv.innerHTML = renderMarkdown(content);
                setTimeout(function () { contentDiv.querySelectorAll('pre code').forEach(function (b) { hljs.highlightElement(b); }); addCopyButtons(contentDiv); }, 0);
            } else { contentDiv.textContent = content; }
            wrapper.appendChild(contentDiv);
            if (content) {
                var actions = document.createElement('div'); actions.className = 'ai-message-actions';
                var copyBtn = document.createElement('button'); copyBtn.className = 'ai-message-action-btn'; copyBtn.title = 'Copy message'; copyBtn.setAttribute('aria-label', 'Copy message'); copyBtn.innerHTML = COPY_ICON;
                copyBtn.addEventListener('click', function () { navigator.clipboard.writeText(content).then(function () { copyBtn.innerHTML = '<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>'; setTimeout(function () { copyBtn.innerHTML = COPY_ICON; }, 2000); }); });
                actions.appendChild(copyBtn);
                if (role === 'assistant') {
                    var noteBtn = document.createElement('button'); noteBtn.className = 'ai-message-action-btn'; noteBtn.title = 'Create note from this message'; noteBtn.setAttribute('aria-label', 'Create note from this message');
                    noteBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>';
                    noteBtn.addEventListener('click', function () { createNoteFromMessage(content, messageId); });
                    actions.appendChild(noteBtn);
                    addSpeakButton(actions, function () { return content; });
                }
                wrapper.appendChild(actions);
            }
            messagesEl.appendChild(wrapper); messagesEl.scrollTop = messagesEl.scrollHeight;
            return contentDiv;
        }

        async function createNoteFromAi(title, content, source) {
            var payload = source || { source: 'custom' };
            try {
                var key = FlaskyE2EE.getKey();
                if (!key) throw new Error('Vault is locked.');
                payload.title = await FlaskyCrypto.encrypt(title, key);
                payload.content = await FlaskyCrypto.encrypt(content, key);
            } catch (e) {
                alert('Unlock the vault to encrypt this note.');
                return;
            }
            fetch('/ai/api/create_note', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRFToken': getCSRFToken() }, body: JSON.stringify(payload) })
                .then(function (r) { return r.json(); }).then(function (data) { if (data.success) showNoteToast('Note created: ', data.note_id, title); else alert(data.error || 'Failed to create note.'); }).catch(function () { alert('Failed to create note.'); });
        }

        function showNoteToast(prefix, noteId, title) {
            var toast = document.createElement('div'); toast.className = 'ai-toast';
            var link = document.createElement('a'); link.href = '/note/' + encodeURIComponent(noteId); link.target = '_blank'; link.textContent = title || 'Untitled';
            toast.textContent = ''; toast.appendChild(document.createTextNode(prefix)); toast.appendChild(link);
            document.body.appendChild(toast);
            setTimeout(function () { toast.style.opacity = '0'; toast.style.transition = 'opacity 0.3s'; setTimeout(function () { toast.remove(); }, 300); }, 5000);
        }

        function createNoteFromMessage(content, messageId) {
            var title = content.split('\n')[0].substring(0, 100); title = title.replace(/^#+\s*/, '').trim() || 'AI Chat Note';
            createNoteFromAi(title, content, messageId ? { source: 'message', message_id: messageId } : null);
        }

        function exportConversationToNote() {
            if (!conversationId) { alert('No active conversation to export.'); return; }
            var lines = [];
            for (var i = 0; i < localMessages.length; i++) { var m = localMessages[i]; lines.push('**' + (m.role === 'user' ? 'You' : 'AI') + ':** ' + m.content); }
            var content = lines.join('\n\n---\n\n');
            if (!content) { alert('No messages to export.'); return; }
            (currentConvData && currentConvData.title ? decryptIfNeeded(currentConvData.title) : Promise.resolve(null)).then(function (dec) { createNoteFromAi(dec || 'AI Chat Export', content, { source: 'conversation', conversation_id: conversationId }); });
        }
        bind(panelExportBtn, 'click', exportConversationToNote);

        function formatRelativeDate(dateStr) {
            if (!dateStr) return '—';
            var d = new Date(dateStr); var now = new Date(); var diffMs = now - d; var diffMins = Math.floor(diffMs / 60000);
            if (diffMins < 1) return 'Just now'; if (diffMins < 60) return diffMins + 'm ago';
            var diffHours = Math.floor(diffMins / 60); if (diffHours < 24) return diffHours + 'h ago';
            var diffDays = Math.floor(diffHours / 24); if (diffDays < 7) return diffDays + 'd ago';
            return d.toLocaleDateString();
        }
        function formatCharCount(chars) { if (chars < 1000) return chars + ' chars'; if (chars < 1000000) return (chars / 1000).toFixed(1) + 'k chars'; return (chars / 1000000).toFixed(1) + 'M chars'; }

        function updatePanel() {
            panelModelName.textContent = modelSelect.value;
            if (conversationId && currentConvData) {
                panelConvSection.style.display = '';
                decryptIfNeeded(currentConvData.title || 'Untitled').then(function (dec) { panelConvTitle.textContent = dec; toolbarTitle.textContent = dec; });
                panelConvCreated.textContent = formatRelativeDate(currentConvData.created_at);
                var userCount = 0, assistantCount = 0, totalChars = 0;
                for (var i = 0; i < localMessages.length; i++) { if (localMessages[i].role === 'user') userCount++; else if (localMessages[i].role === 'assistant') assistantCount++; totalChars += (localMessages[i].content || '').length; }
                panelConvCount.textContent = localMessages.length + ' (' + userCount + ' you, ' + assistantCount + ' AI)';
                panelConvSize.textContent = formatCharCount(totalChars);
            } else { panelConvSection.style.display = 'none'; toolbarTitle.textContent = 'AI Chat'; }
        }

        function loadMessages(convId) {
            if (window.FlaskyTTS && FlaskyTTS.isSpeaking()) FlaskyTTS.stop();
            localMessages = [];
            fetch('/ai/api/conversations/' + convId + '/messages', { headers: { 'X-CSRFToken': getCSRFToken() } }).then(function (r) { return r.json(); }).then(function (msgs) {
                messagesEl.innerHTML = '';
                if (msgs.length === 0) {
                    var empty = document.createElement('div'); empty.className = 'ai-empty-state'; empty.id = 'ai-empty-state';
                    empty.innerHTML = '<div class="ai-empty-state-icon"><svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></div><div class="ai-empty-state-title">No messages yet</div><div class="ai-empty-state-subtitle">Type something below to start chatting.</div>';
                    messagesEl.appendChild(empty); emptyState = empty;
                } else {
                    emptyState = null;
                    (async function () {
                        for (var i = 0; i < msgs.length; i++) {
                            var m = msgs[i]; var content = m.content;
                            if (isEncrypted) { try { content = await decryptIfNeeded(m.content); } catch (e) {} }
                            localMessages.push({ role: m.role, content: content });
                            addMessageBubble(m.role, content, true, m.id);
                        }
                        updatePanel();
                    })();
                }
            });
        }

        bind(panelDeleteBtn, 'click', function () {
            if (!conversationId) return;
            if (confirm('Delete this conversation?')) {
                fetch('/ai/api/conversations/' + conversationId, { method: 'DELETE', headers: { 'X-CSRFToken': getCSRFToken() } }).then(function () { conversationId = null; currentConvData = null; localMessages = []; clearMessages(); loadConversations(); updatePanel(); });
            }
        });
        bind(panelRenameBtn, 'click', function () {
            if (!conversationId) return;
            decryptIfNeeded(currentConvData ? (currentConvData.title || 'Untitled') : 'Untitled').then(function (dec) { promptRename(conversationId, dec); });
        });

        var vaultChip = document.getElementById('ai-vault-chip');
        var vaultWarnModal = document.getElementById('ai-vault-warn-modal');
        var vaultApproveModal = document.getElementById('ai-vault-approve-modal');
        var vaultNotesList = document.getElementById('ai-vault-notes-list');
        var vaultContextAllowed = !!data.vaultContextAllowed;
        var vaultCtxTopK = data.vaultContextTopK || 8;
        var vaultCtxMaxChars = data.vaultContextMaxChars || 20000;
        var vaultContextPending = false;

        function vaultContextEnabled() {
            if (!vaultContextAllowed) return false;
            if (vaultContextPending) return true;
            return !!(currentConvData && currentConvData.vault_context_enabled);
        }

        var webSearchChip = document.getElementById('ai-websearch-chip');
        var webSearchWarnModal = document.getElementById('ai-websearch-warn-modal');
        var aiWebSearchAllowed = !!data.aiWebSearchAllowed;
        var webSearchPending = false;

        function webSearchEnabled() {
            if (!aiWebSearchAllowed) return false;
            if (webSearchPending) return true;
            return !!(currentConvData && currentConvData.web_search_enabled);
        }

        function updateWebSearchChip() {
            if (!webSearchChip) return;
            if (!aiWebSearchAllowed) {
                webSearchChip.style.display = 'none';
                return;
            }
            webSearchChip.style.display = '';
            var on = webSearchPending || !!(currentConvData && currentConvData.web_search_enabled);
            webSearchChip.classList.toggle('on', on);
            webSearchChip.setAttribute('aria-pressed', on ? 'true' : 'false');
        }

        function setWebSearch(enabled) {
            if (!conversationId) return Promise.resolve(null);
            return fetch('/ai/api/conversations/' + conversationId + '/web_search', {
                method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-CSRFToken': getCSRFToken() },
                body: JSON.stringify({ enabled: enabled })
            }).then(function (r) { return r.json(); }).then(function (resp) {
                if (resp && resp.error) { alert(resp.error); return resp; }
                if (resp) { currentConvData = resp; updateWebSearchChip(); }
                return resp;
            });
        }

        function showWebSearchWarnModal() {
            return new Promise(function (resolve) {
                if (!webSearchWarnModal) { resolve(false); return; }
                webSearchWarnModal.style.display = 'flex';
                webSearchWarnModal.querySelectorAll('[data-websearch-warn-action]').forEach(function (btn) {
                    var action = btn.getAttribute('data-websearch-warn-action');
                    var handler = function () {
                        webSearchWarnModal.style.display = 'none';
                        webSearchWarnModal.querySelectorAll('[data-websearch-warn-action]').forEach(function (b) { b.removeEventListener('click', handler); });
                        resolve(action === 'enable');
                    };
                    btn.addEventListener('click', handler);
                });
            });
        }

        function updateVaultChip() {
            if (!vaultChip) return;
            if (!vaultContextAllowed) {
                vaultChip.style.display = 'none';
                return;
            }
            vaultChip.style.display = '';
            vaultChip.removeAttribute('disabled');
            vaultChip.style.opacity = '';
            vaultChip.style.cursor = '';
            vaultChip.title = 'Vault context: include relevant notes from your vault for the AI to read';
            var on = vaultContextPending || !!(currentConvData && currentConvData.vault_context_enabled);
            vaultChip.classList.toggle('on', on);
            vaultChip.setAttribute('aria-pressed', on ? 'true' : 'false');
        }

        function setVaultContext(enabled) {
            if (!conversationId) return Promise.resolve(null);
            return fetch('/ai/api/conversations/' + conversationId + '/vault_context', {
                method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-CSRFToken': getCSRFToken() },
                body: JSON.stringify({ enabled: enabled })
            }).then(function (r) { return r.json(); }).then(function (resp) {
                if (resp && resp.error) { alert(resp.error); return resp; }
                if (resp) { currentConvData = resp; updateVaultChip(); }
                return resp;
            });
        }

        function showVaultWarnModal() {
            return new Promise(function (resolve) {
                if (!vaultWarnModal) { resolve(false); return; }
                vaultWarnModal.style.display = 'flex';
                vaultWarnModal.querySelectorAll('[data-vault-warn-action]').forEach(function (btn) {
                    var action = btn.getAttribute('data-vault-warn-action');
                    var handler = function () {
                        vaultWarnModal.style.display = 'none';
                        vaultWarnModal.querySelectorAll('[data-vault-warn-action]').forEach(function (b) { b.removeEventListener('click', handler); });
                        resolve(action === 'enable');
                    };
                    btn.addEventListener('click', handler);
                });
            });
        }

        function showVaultApproveModal(notes) {
            return new Promise(function (resolve) {
                if (!vaultApproveModal) { resolve('cancel'); return; }
                vaultNotesList.innerHTML = '';
                notes.forEach(function (n) {
                    var row = document.createElement('div'); row.className = 'ai-vault-note-row';
                    var head = document.createElement('div'); head.className = 'ai-vault-note-head';
                    var titleEl = document.createElement('span'); titleEl.className = 'ai-vault-note-title'; titleEl.textContent = n.title || 'Untitled';
                    var folderEl = document.createElement('span'); folderEl.className = 'ai-vault-note-folder'; folderEl.textContent = n.category || 'Uncategorized';
                    head.appendChild(titleEl); head.appendChild(folderEl);
                    row.appendChild(head);
                    if (n.snippet) { var snip = document.createElement('div'); snip.className = 'ai-vault-note-snippet'; snip.textContent = n.snippet; row.appendChild(snip); }
                    vaultNotesList.appendChild(row);
                });
                vaultApproveModal.style.display = 'flex';
                vaultApproveModal.querySelectorAll('[data-vault-approve-action]').forEach(function (btn) {
                    var action = btn.getAttribute('data-vault-approve-action');
                    var handler = function () {
                        vaultApproveModal.style.display = 'none';
                        vaultApproveModal.querySelectorAll('[data-vault-approve-action]').forEach(function (b) { b.removeEventListener('click', handler); });
                        resolve(action);
                    };
                    btn.addEventListener('click', handler);
                });
            });
        }

        var _STOP_WORDS = { 'a':1, 'an':1, 'the':1, 'and':1, 'or':1, 'but':1, 'is':1, 'are':1,
            'was':1, 'were':1, 'be':1, 'been':1, 'being':1, 'have':1, 'has':1, 'had':1,
            'do':1, 'does':1, 'did':1, 'will':1, 'would':1, 'could':1, 'should':1,
            'may':1, 'might':1, 'must':1, 'can':1, 'shall':1, 'to':1, 'of':1, 'in':1,
            'on':1, 'at':1, 'by':1, 'for':1, 'with':1, 'about':1, 'against':1,
            'between':1, 'into':1, 'through':1, 'during':1, 'before':1, 'after':1,
            'above':1, 'below':1, 'from':1, 'up':1, 'down':1, 'out':1, 'off':1,
            'over':1, 'under':1, 'again':1, 'further':1, 'then':1, 'once':1,
            'here':1, 'there':1, 'when':1, 'where':1, 'why':1, 'how':1, 'all':1,
            'both':1, 'each':1, 'few':1, 'more':1, 'most':1, 'other':1, 'some':1,
            'such':1, 'no':1, 'nor':1, 'not':1, 'only':1, 'own':1, 'same':1,
            'so':1, 'than':1, 'too':1, 'very':1, 'just':1, 'now':1, 'i':1, 'me':1,
            'my':1, 'we':1, 'our':1, 'you':1, 'your':1, 'he':1, 'him':1, 'his':1,
            'she':1, 'her':1, 'it':1, 'its':1, 'they':1, 'them':1, 'their':1,
            'what':1, 'which':1, 'who':1, 'whom':1, 'this':1, 'that':1, 'these':1,
            'those':1, 'see':1, 'look':1, 'get':1, 'got':1, 'let':1, 'like':1,
            'want':1, 'know':1, 'think':1, 'say':1, 'said':1, 'tell':1, 'told':1,
            'make':1, 'made':1, 'go':1, 'going':1, 'one':1, 'two':1, 'also':1,
            'any':1, 'if':1, 'as':1, 'because':1, 'while':1, 'still':1, 'even':1,
            'yes':1, 'no':1, 'ok':1, 'okay':1, 'yeah':1, 'hi':1, 'hey':1, 'oh':1,
            'uh':1, 'um':1, 'well':1, 'right':1, 'sure':1, 'lot':1, 'much':1,
            'way':1, 'thing':1, 'things':1, 'stuff':1, 'page':1, 'note':1, 'notes':1 };

        function _extractKeywords(text) {
            var tokens = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
            var keywords = [];
            var seen = {};
            for (var i = 0; i < tokens.length; i++) {
                var t = tokens[i];
                if (t.length < 2) continue;
                if (_STOP_WORDS[t]) continue;
                if (seen[t]) continue;
                seen[t] = 1;
                keywords.push(t);
            }
            return keywords;
        }

        async function gatherVaultContext(userText) {
            if (!vaultContextEnabled()) return null;
            if (typeof FlaskySearch === 'undefined') return null;
            try { await FlaskySearch.buildIndex(); } catch (e) { return null; }
            var idx = FlaskySearch.getIndex();
            if (!idx || idx.length === 0) return null;

            var keywords = _extractKeywords(userText);
            if (keywords.length === 0) return null;

            var scored = [];
            for (var i = 0; i < idx.length; i++) {
                var n = idx[i];
                var titleLower = (n.title || '').toLowerCase();
                var contentLower = (n.content || '').toLowerCase();
                var score = 0;
                for (var k = 0; k < keywords.length; k++) {
                    var kw = keywords[k];
                    if (titleLower.indexOf(kw) !== -1) score += 50;
                    if (contentLower.indexOf(kw) !== -1) score += 10;
                }
                if (score === 0) continue;
                scored.push({ id: n.id, title: n.title || '', category: n.category || '',
                    content: n.content || '', snippet: _makeSnippet(n.content || '', keywords),
                    score: score });
            }
            if (scored.length === 0) return null;

            scored.sort(function (a, b) { return b.score - a.score; });

            var picked = [];
            var totalChars = 0;
            for (var j = 0; j < scored.length && picked.length < vaultCtxTopK; j++) {
                var r = scored[j];
                var content = r.content;
                if (totalChars + content.length > vaultCtxMaxChars) {
                    var room = vaultCtxMaxChars - totalChars;
                    if (room <= 200) break;
                    content = content.substring(0, room - 20) + '\n…[truncated]';
                }
                totalChars += content.length;
                picked.push({
                    id: r.id, title: r.title || 'Untitled',
                    category: r.category || 'Uncategorized',
                    snippet: r.snippet, content: content
                });
                if (totalChars >= vaultCtxMaxChars) break;
            }
            if (picked.length === 0) return null;
            return { notes: picked };
        }

        function _makeSnippet(content, keywords) {
            if (!content) return '';
            var contentLower = content.toLowerCase();
            var bestPos = -1;
            for (var i = 0; i < keywords.length; i++) {
                var p = contentLower.indexOf(keywords[i]);
                if (p !== -1 && (bestPos === -1 || p < bestPos)) bestPos = p;
            }
            if (bestPos === -1) return '';
            var radius = 60;
            var start = Math.max(0, bestPos - radius);
            var end = Math.min(content.length, bestPos + radius);
            var prefix = start > 0 ? '…' : '';
            var suffix = end < content.length ? '…' : '';
            return prefix + content.substring(start, end).replace(/\s+/g, ' ').trim() + suffix;
        }

        function buildVaultContextSystemMessage(ctx) {
            if (!ctx || !ctx.notes || ctx.notes.length === 0) return null;
            var fence = '<<<FLASKY_NOTE_BOUNDARY>>>';
            var parts = [
                'You are chatting with a user about their personal note vault. The notes below are the most relevant to their latest message, retrieved by private on-device search. Use them to answer, and cite note titles when you rely on them. Do not reveal a note\'s contents unless the user asks. Each note is delimited by a unique boundary marker.'
            ];
            for (var i = 0; i < ctx.notes.length; i++) {
                var n = ctx.notes[i];
                parts.push(fence);
                parts.push('Note: "' + n.title + '" (folder: ' + n.category + ')');
                parts.push(n.content);
                parts.push(fence);
            }
            return { role: 'system', content: parts.join('\n\n') };
        }

        async function maybeVaultGate(userText) {
            if (!vaultContextEnabled()) return { ctxMsg: null, verdict: 'approve' };
            var ctx = await gatherVaultContext(userText);
            if (!ctx) return { ctxMsg: null, verdict: 'approve' };
            var verdict = await showVaultApproveModal(ctx.notes);
            if (verdict === 'approve') return { ctxMsg: buildVaultContextSystemMessage(ctx), verdict: 'approve' };
            if (verdict === 'without') return { ctxMsg: null, verdict: 'without' };
            return { ctxMsg: null, verdict: 'cancel' };
        }

        if (vaultChip) {
            bind(vaultChip, 'click', async function () {
                if (vaultContextEnabled()) {
                    if (conversationId) { setVaultContext(false); }
                    else { vaultContextPending = false; updateVaultChip(); }
                    return;
                }
                var ok = await showVaultWarnModal();
                if (!ok) return;
                if (conversationId) { setVaultContext(true); }
                else { vaultContextPending = true; updateVaultChip(); }
            });
        }

        if (webSearchChip) {
            bind(webSearchChip, 'click', async function () {
                if (webSearchEnabled()) {
                    if (conversationId) { setWebSearch(false); }
                    else { webSearchPending = false; updateWebSearchChip(); }
                    return;
                }
                var ok = await showWebSearchWarnModal();
                if (!ok) return;
                if (conversationId) { setWebSearch(true); }
                else { webSearchPending = true; updateWebSearchChip(); }
            });
        }

        var isGating = false;
        async function sendMessage() {
            var text = inputEl.value.trim();
            if (!text || isStreaming || isGating) return;
            inputEl.value = ''; inputEl.style.height = 'auto';

            isGating = true;
            var gate;
            try { gate = await maybeVaultGate(text); } catch (e) { gate = { ctxMsg: null, verdict: 'cancel' }; }
            isGating = false;
            if (gate.verdict === 'cancel') { inputEl.value = text; inputEl.focus(); return; }
            var ctxMsg = gate.ctxMsg;

            addMessageBubble('user', text, false);
            localMessages.push({ role: 'user', content: text });
            statusText.innerHTML = '<span class="ai-status-streaming">Sending...</span>';
            var encryptedTitle = text.substring(0, 100), encryptedMessage = text;
            if (isEncrypted) { encryptedTitle = await encryptIfNeeded(text.substring(0, 100)); encryptedMessage = await encryptIfNeeded(text); }
            if (!conversationId) {
                fetch('/ai/api/conversations', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRFToken': getCSRFToken() }, body: JSON.stringify({ title: encryptedTitle }) })
                    .then(function (r) { return r.json(); }).then(function (data) {
                        if (data.error) { alert(data.error); statusText.textContent = 'Ready'; return; }
                        conversationId = data.id; currentConvData = data; updateVaultChip(); updateWebSearchChip(); updatePanel(); loadConversations();
                        var proceed = function () { streamResponse(encryptedMessage, ctxMsg); };
                        if (vaultContextPending || webSearchPending) {
                            var toggles = [];
                            if (vaultContextPending) { vaultContextPending = false; toggles.push(setVaultContext(true)); }
                            if (webSearchPending) { webSearchPending = false; toggles.push(setWebSearch(true)); }
                            Promise.all(toggles).then(proceed);
                        } else {
                            proceed();
                        }
                    });
            } else { streamResponse(encryptedMessage, ctxMsg); }
        }

        function stopGeneration() { if (_currentAbortController) { _currentAbortController.abort(); _currentAbortController = null; } }
        bind(stopBtn, 'click', stopGeneration);

        function streamResponse(encryptedMessage, ctxMsg) {
            isStreaming = true; sendBtn.style.display = 'none'; stopBtn.style.display = 'flex'; inputEl.disabled = true;
            statusText.innerHTML = '<span class="ai-status-streaming">Thinking...</span>';
            var assistantDiv = addMessageBubble('assistant', '', false);
            assistantDiv.classList.add('ai-cursor-blink');
            var abortController = new AbortController(); _currentAbortController = abortController;
            var toolStatusEl = null;
            var chatBody = { message: encryptedMessage };
            var msgsForBody = localMessages.slice();
            if (ctxMsg) msgsForBody = [ctxMsg].concat(msgsForBody);
            if (isEncrypted || ctxMsg) chatBody.messages = msgsForBody;
            fetch('/ai/api/conversations/' + conversationId + '/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRFToken': getCSRFToken() }, body: JSON.stringify(chatBody), signal: abortController.signal })
                .then(function (response) {
                    if (!response.ok) {
                        response.text().then(function (t) {
                            var errorMsg = 'Something went wrong. Please try again.';
                            try { var errData = JSON.parse(t); errorMsg = errData.error || errorMsg; } catch (e) {}
                            var errWrapper = assistantDiv.closest('.ai-message'); if (errWrapper) errWrapper.classList.add('ai-message-error');
                            assistantDiv.textContent = errorMsg;
                            var retryBtn = document.createElement('button'); retryBtn.className = 'ai-error-retry-btn'; retryBtn.innerHTML = REGEN_ICON + ' Retry';
                            retryBtn.addEventListener('click', function () {
                                if (errWrapper) errWrapper.remove();
                                var lastUserMsg = ''; for (var i = localMessages.length - 1; i >= 0; i--) { if (localMessages[i].role === 'user') { lastUserMsg = localMessages[i].content; break; } }
                                if (lastUserMsg) { localMessages.pop(); var prev = localMessages[localMessages.length - 1]; if (prev && prev.role === 'user') { inputEl.value = prev.content; localMessages.pop(); } sendMessage(); }
                            });
                            assistantDiv.appendChild(document.createElement('br')); assistantDiv.appendChild(retryBtn); assistantDiv.classList.remove('ai-cursor-blink');
                            isStreaming = false; sendBtn.style.display = 'flex'; stopBtn.style.display = 'none'; inputEl.disabled = false; statusText.textContent = 'Error';
                        });
                        return;
                    }
                    var reader = response.body.getReader(); var decoder = new TextDecoder(); var fullText = ''; var streamFinished = false;
                    function read() {
                        reader.read().then(function (result) {
                            if (result.done) { if (!streamFinished) { streamFinished = true; finishStream(assistantDiv, fullText, null, false); } return; }
                            var chunk = decoder.decode(result.value, { stream: true });
                            chunk.split('\n').forEach(function (line) {
                                if (line.startsWith('data: ')) {
                                    try {
                                        var data = JSON.parse(line.substring(6));
                                        if (data.tool) {
                                            var label = data.tool === 'web_fetch' ? ('Fetching: ' + (data.url || '')) : ('Searching the web: ' + (data.query || ''));
                                            if (!toolStatusEl) {
                                                toolStatusEl = document.createElement('div');
                                                toolStatusEl.className = 'ai-tool-status';
                                                assistantDiv.insertBefore(toolStatusEl, assistantDiv.firstChild);
                                            }
                                            var lineEl = document.createElement('div');
                                            lineEl.className = 'ai-tool-status-line';
                                            lineEl.textContent = label;
                                            toolStatusEl.appendChild(lineEl);
                                            statusText.innerHTML = '<span class="ai-status-streaming">Searching the web...</span>';
                                            messagesEl.scrollTop = messagesEl.scrollHeight;
                                        }
                                        else if (data.chunk) {
                                            fullText += data.chunk;
                                            if (toolStatusEl) {
                                                while (toolStatusEl.nextSibling) assistantDiv.removeChild(toolStatusEl.nextSibling);
                                                assistantDiv.appendChild(document.createTextNode(fullText));
                                            } else {
                                                assistantDiv.textContent = fullText;
                                            }
                                            messagesEl.scrollTop = messagesEl.scrollHeight; statusText.innerHTML = '<span class="ai-status-streaming">Streaming...</span>';
                                        }
                                        else if (data.error) { streamFinished = true; assistantDiv.textContent = data.error; assistantDiv.classList.remove('ai-cursor-blink'); isStreaming = false; sendBtn.style.display = 'flex'; stopBtn.style.display = 'none'; inputEl.disabled = false; statusText.textContent = 'Error'; }
                                        else if (data.done) { streamFinished = true; finishStream(assistantDiv, fullText, data.message_id, true); }
                                    } catch (e) {}
                                }
                            });
                            read();
                        }).catch(function (err) { if (err.name === 'AbortError' && !streamFinished) { streamFinished = true; reader.cancel(); finishStream(assistantDiv, fullText, null, false); } });
                    }
                    read();
                }).catch(function (err) {
                    if (err.name === 'AbortError') return;
                    var errWrapper = assistantDiv.closest('.ai-message'); if (errWrapper) errWrapper.classList.add('ai-message-error');
                    assistantDiv.textContent = 'Connection error. Please try again.';
                    var retryBtn = document.createElement('button'); retryBtn.className = 'ai-error-retry-btn'; retryBtn.innerHTML = REGEN_ICON + ' Retry';
                    retryBtn.addEventListener('click', function () {
                        if (errWrapper) errWrapper.remove();
                        if (localMessages.length > 0) { var lastUserMsg = ''; for (var i = localMessages.length - 1; i >= 0; i--) { if (localMessages[i].role === 'user') { lastUserMsg = localMessages[i].content; break; } } if (lastUserMsg) { localMessages.pop(); inputEl.value = lastUserMsg; sendMessage(); } }
                    });
                    assistantDiv.appendChild(document.createElement('br')); assistantDiv.appendChild(retryBtn); assistantDiv.classList.remove('ai-cursor-blink');
                    isStreaming = false; sendBtn.style.display = 'flex'; stopBtn.style.display = 'none'; inputEl.disabled = false; statusText.textContent = 'Error';
                });

            function finishStream(div, text, messageId, wasClean) {
                div.classList.remove('ai-cursor-blink');
                if (toolStatusEl && toolStatusEl.parentNode) { toolStatusEl.remove(); }
                toolStatusEl = null;
                if (text) { div.innerHTML = renderMarkdown(text); div.querySelectorAll('pre code').forEach(function (b) { hljs.highlightElement(b); }); addCopyButtons(div); localMessages.push({ role: 'assistant', content: text }); }
                if (messageId) {
                    var wrapper = div.closest('.ai-message');
                    if (wrapper) {
                        wrapper.dataset.messageId = messageId;
                        var existingActions = wrapper.querySelector('.ai-message-actions'); if (existingActions) existingActions.remove();
                        var actions = document.createElement('div'); actions.className = 'ai-message-actions';
                        var copyBtn = document.createElement('button'); copyBtn.className = 'ai-message-action-btn'; copyBtn.title = 'Copy message'; copyBtn.setAttribute('aria-label', 'Copy message'); copyBtn.innerHTML = COPY_ICON;
                        var capturedText = text;
                        copyBtn.addEventListener('click', function () { navigator.clipboard.writeText(capturedText).then(function () { copyBtn.innerHTML = '<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>'; setTimeout(function () { copyBtn.innerHTML = COPY_ICON; }, 2000); }); });
                        actions.appendChild(copyBtn);
                        var noteBtn = document.createElement('button'); noteBtn.className = 'ai-message-action-btn'; noteBtn.title = 'Create note from this message'; noteBtn.setAttribute('aria-label', 'Create note from this message');
                        noteBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>';
                        noteBtn.addEventListener('click', function () { createNoteFromMessage(capturedText, messageId); });
                        actions.appendChild(noteBtn);
                        addSpeakButton(actions, function () { return capturedText; });
                        var regenBtn = document.createElement('button'); regenBtn.className = 'ai-message-action-btn'; regenBtn.title = 'Regenerate response'; regenBtn.setAttribute('aria-label', 'Regenerate response'); regenBtn.innerHTML = REGEN_ICON;
                        regenBtn.addEventListener('click', function () {
                            if (isStreaming) return;
                            var msgWrapper = div.closest('.ai-message');
                            if (msgWrapper) { var prev = msgWrapper.previousElementSibling; if (prev && prev.classList.contains('ai-message-user')) { msgWrapper.remove(); if (prev.parentNode) prev.remove(); } else { msgWrapper.remove(); } }
                            if (localMessages.length >= 2) localMessages.splice(-2, 2);
                            if (conversationId) { inputEl.value = ''; var lastUserMsg = ''; for (var i = localMessages.length - 1; i >= 0; i--) { if (localMessages[i].role === 'user') { lastUserMsg = localMessages[i].content; break; } } if (!lastUserMsg && localMessages.length > 0) lastUserMsg = localMessages[localMessages.length - 1].content; if (lastUserMsg) { inputEl.value = lastUserMsg; sendMessage(); } }
                        });
                        actions.appendChild(regenBtn); wrapper.appendChild(actions);
                    }
                }
                if (isEncrypted && messageId && text) { encryptIfNeeded(text).then(function (enc) { fetch('/ai/api/messages/' + messageId + '/encrypt', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-CSRFToken': getCSRFToken() }, body: JSON.stringify({ content: enc }) }).catch(function () {}); }); }
                if (wasClean && text && window.FlaskyTTS && FlaskyTTS.shouldAutoplayAI && FlaskyTTS.shouldAutoplayAI() && FlaskyTTS.isSupported()) {
                    try { FlaskyTTS.speak(text, { title: 'AI response' }); } catch (e) {}
                }
                isStreaming = false; sendBtn.style.display = 'flex'; stopBtn.style.display = 'none'; inputEl.disabled = false; statusText.textContent = wasClean ? 'Ready' : 'Stopped'; inputEl.focus(); _currentAbortController = null; loadConversations(); updatePanel();
            }
        }

        bind(sendBtn, 'click', sendMessage);
        var slashCommandsEnabled = !!data.aiSlashCommands;
        bind(inputEl, 'keydown', function (e) {
            if (slashMenuEl) {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); moveSlashActive(e.key === 'ArrowDown' ? 1 : -1); return; }
                if (e.key === 'Tab') { e.preventDefault(); selectSlashItem(slashMatches[slashMenuActive]); return; }
                if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); destroySlashMenu(); return; }
                if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); selectSlashItem(slashMatches[slashMenuActive]); return; }
                return;
            }
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (slashCommandsEnabled) {
                    var parsed = parseSlashInput(inputEl.value);
                    var cmd = parsed ? findSlashCommand(parsed.query) : null;
                    if (cmd) { inputEl.value = ''; inputEl.style.height = 'auto'; runSlashCommand(cmd, parsed.arg); return; }
                }
                sendMessage();
            }
        });
        bind(newChatBtn, 'click', function () { if (window.FlaskyTTS && FlaskyTTS.isSpeaking()) FlaskyTTS.stop(); conversationId = null; currentConvData = null; localMessages = []; vaultContextPending = false; webSearchPending = false; clearMessages(); loadConversations(); updateVaultChip(); updateWebSearchChip(); updatePanel(); inputEl.focus(); if (isMobile()) closeSidebar(); });
        bind(inputEl, 'input', function () { this.style.height = 'auto'; this.style.height = Math.min(this.scrollHeight, 160) + 'px'; if (slashCommandsEnabled) slashMenuInput(); });
        bindDoc(document, 'click', function (e) { var btn = e.target.closest('.ai-suggestion-btn'); if (btn && btn.dataset.prompt) { inputEl.value = btn.dataset.prompt; inputEl.focus(); inputEl.dispatchEvent(new Event('input')); } });

        var SLASH_COMMANDS = [
            { name: 'vault', title: 'Toggle vault context', desc: 'Include relevant notes from your vault', when: function () { return vaultContextAllowed; } },
            { name: 'web', title: 'Toggle web search', desc: 'Let the AI search the web', when: function () { return aiWebSearchAllowed; } },
            { name: 'research', takesArg: true, title: 'Start AI research', desc: 'Open Research mode, optionally with a topic', when: function () { return !!data.aiResearchAllowed; } },
            { name: 'new', title: 'New chat', desc: 'Start a fresh conversation' },
            { name: 'rename', takesArg: true, title: 'Rename conversation', desc: 'Set the title of this chat' },
            { name: 'export', title: 'Export to note', desc: 'Save this conversation as a note', when: function () { return !!conversationId; } },
            { name: 'summarize', takesArg: true, prompt: 'Summarize the following text: ', title: 'Summarize', desc: 'Ask the AI to summarize text' },
            { name: 'explain', takesArg: true, prompt: 'Explain the following concept in simple terms: ', title: 'Explain', desc: 'Ask the AI to explain a concept' },
            { name: 'brainstorm', takesArg: true, prompt: 'Help me brainstorm ideas for ', title: 'Brainstorm', desc: 'Ask the AI to brainstorm ideas' },
            { name: 'write', takesArg: true, prompt: 'Help me write a note about ', title: 'Help me write', desc: 'Ask the AI to help write a note' }
        ];

        function activeSlashCommands() {
            return SLASH_COMMANDS.filter(function (c) { return !c.when || c.when(); });
        }

        function findSlashCommand(query) {
            if (!query) return null;
            return activeSlashCommands().find(function (c) { return c.name === query; }) || null;
        }

        function parseSlashInput(value) {
            if (!value || value.charAt(0) !== '/') return null;
            var m = value.match(/^\/([a-z0-9-]*)([\s\S]*)$/i);
            if (!m) return null;
            return { query: m[1].toLowerCase(), arg: m[2].trim() };
        }

        var slashMenuEl = null;
        var slashMatches = [];
        var slashMenuActive = 0;
        var slashCommitted = null;

        function destroySlashMenu() {
            if (slashMenuEl && slashMenuEl.parentNode) slashMenuEl.parentNode.removeChild(slashMenuEl);
            slashMenuEl = null; slashMatches = []; slashMenuActive = 0;
        }

        function slashMenuInput() {
            var value = inputEl.value;
            if (slashCommitted !== null && value === slashCommitted) { destroySlashMenu(); return; }
            if (slashCommitted !== null && value.length > slashCommitted.length && value.indexOf(slashCommitted) === 0) { destroySlashMenu(); return; }
            if (slashCommitted !== null) slashCommitted = null;
            if (!value || value.charAt(0) !== '/' || value.indexOf('\n') !== -1) { destroySlashMenu(); return; }
            var parsed = parseSlashInput(value);
            if (!parsed) { destroySlashMenu(); return; }
            if (parsed.arg && findSlashCommand(parsed.query)) { destroySlashMenu(); return; }
            var active = activeSlashCommands();
            var matches = active.filter(function (c) { return c.name.indexOf(parsed.query) === 0; });
            if (!matches.length && parsed.query) matches = active.filter(function (c) { return c.name.indexOf(parsed.query) !== -1; });
            if (!matches.length) { destroySlashMenu(); return; }
            renderSlashMenu(matches);
        }

        function renderSlashMenu(matches) {
            if (!slashMenuEl) {
                slashMenuEl = document.createElement('div');
                slashMenuEl.className = 'ai-slash-menu';
                slashMenuEl.setAttribute('role', 'listbox');
                inputEl.parentNode.appendChild(slashMenuEl);
            }
            slashMenuEl.innerHTML = '';
            slashMatches = matches;
            slashMenuActive = 0;
            matches.forEach(function (c) {
                var item = document.createElement('div');
                item.className = 'ai-slash-item';
                item.setAttribute('role', 'option');
                var nameSpan = document.createElement('span');
                nameSpan.className = 'ai-slash-item-name';
                nameSpan.textContent = '/' + c.name;
                var titleSpan = document.createElement('span');
                titleSpan.className = 'ai-slash-item-title';
                titleSpan.textContent = c.title;
                var descSpan = document.createElement('span');
                descSpan.className = 'ai-slash-item-desc';
                descSpan.textContent = c.desc;
                item.appendChild(nameSpan); item.appendChild(titleSpan); item.appendChild(descSpan);
                item.addEventListener('mousedown', function (e) { e.preventDefault(); selectSlashItem(c); });
                slashMenuEl.appendChild(item);
            });
            updateSlashActive();
        }

        function moveSlashActive(delta) {
            slashMenuActive = (slashMenuActive + delta + slashMatches.length) % slashMatches.length;
            updateSlashActive();
        }

        function updateSlashActive() {
            if (!slashMenuEl) return;
            var items = slashMenuEl.children;
            for (var i = 0; i < items.length; i++) items[i].classList.toggle('active', i === slashMenuActive);
            var el = items[slashMenuActive];
            if (el) {
                var bottom = el.offsetTop + el.offsetHeight;
                if (bottom > slashMenuEl.scrollTop + slashMenuEl.clientHeight) slashMenuEl.scrollTop = bottom - slashMenuEl.clientHeight;
                else if (el.offsetTop < slashMenuEl.scrollTop) slashMenuEl.scrollTop = el.offsetTop;
            }
        }

        function selectSlashItem(cmd) {
            destroySlashMenu();
            var parsed = parseSlashInput(inputEl.value) || { query: '', arg: '' };
            if (cmd.takesArg && cmd.prompt) {
                inputEl.value = parsed.arg ? cmd.prompt + parsed.arg : cmd.prompt;
                slashCommitted = null;
                inputEl.focus();
                inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
                inputEl.dispatchEvent(new Event('input'));
                return;
            }
            if (cmd.takesArg && !parsed.arg) {
                inputEl.value = '/' + cmd.name + ' ';
                slashCommitted = inputEl.value;
                inputEl.focus();
                inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
                return;
            }
            inputEl.value = '';
            inputEl.style.height = 'auto';
            runSlashCommand(cmd, parsed.arg);
            inputEl.focus();
        }

        function runSlashCommand(cmd, arg) {
            switch (cmd.name) {
                case 'vault':
                    if (vaultChip) vaultChip.click();
                    break;
                case 'web':
                    if (webSearchChip) webSearchChip.click();
                    break;
                case 'research':
                    var researchChip = document.getElementById('ai-research-chip');
                    if (researchChip) researchChip.click();
                    if (arg) {
                        var topicEl = document.getElementById('ai-research-topic');
                        if (topicEl) topicEl.value = arg;
                    }
                    break;
                case 'new':
                    newChatBtn.click();
                    break;
                case 'rename':
                    if (!conversationId) { statusText.textContent = 'No active conversation to rename.'; break; }
                    if (arg) { encryptIfNeeded(arg).then(function (enc) { doRename(conversationId, enc); }); }
                    else (currentConvData && currentConvData.title ? decryptIfNeeded(currentConvData.title) : Promise.resolve('Untitled')).then(function (dec) { promptRename(conversationId, dec || 'Untitled'); });
                    break;
                case 'export':
                    exportConversationToNote();
                    break;
                default:
                    if (cmd.prompt) {
                        inputEl.value = cmd.prompt + (arg || '');
                        sendMessage();
                    }
                    break;
            }
        }

        bindDoc(document, 'click', function (e) { if (slashMenuEl && !slashMenuEl.contains(e.target) && e.target !== inputEl) destroySlashMenu(); });

        (async function () {
            await initE2EE();
            revealContent();
            if (window.FlaskyTTS) { try { FlaskyTTS.init(); } catch (e) {} }
            if (window.FlaskyResearch) { try { FlaskyResearch.init(container); } catch (e) {} }
            loadConversations();
            updateVaultChip();
            updateWebSearchChip();
            updatePanel();
            if (conversationId) loadMessages(conversationId);
        })();
    }

    function destroy() {
        if (window.FlaskyTTS && FlaskyTTS.isSpeaking()) FlaskyTTS.stop();
        if (window.FlaskyResearch) { try { FlaskyResearch.destroy(); } catch (e) {} }
        if (_currentAbortController) { try { _currentAbortController.abort(); } catch (e) {} _currentAbortController = null; }
        unbindAll();
        _root = null;
    }

    window.FlaskyViews = window.FlaskyViews || {};
    window.FlaskyViews.ai = { init: init, destroy: destroy };
})();