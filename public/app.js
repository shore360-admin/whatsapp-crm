(() => {
    'use strict';

    const state = {
        token: localStorage.getItem('token'),
        activeCustomerId: null,
        activeCustomerPhone: null,
        customers: [],
        pollInterval: null,
        pollInFlight: false,
        historyController: null,
        historyRequestId: 0,
        sessionController: new AbortController(),
        bubbles: new Map(),
        bubbleSnapshots: new Map(),
        unknownSendsByPhone: new Map()
    };

    const el = Object.fromEntries([
        'login-container', 'crm-container', 'login-form', 'login-error', 'customer-list',
        'no-chat-selected', 'active-chat', 'chat-messages', 'message-form', 'message-input',
        'send-btn', 'send-feedback', 'logout-btn', 'active-customer-name',
        'active-customer-phone', 'save-name-btn'
    ].map(id => [id, document.getElementById(id)]));

    function combineSignals(signal) {
        return signal ? AbortSignal.any([signal, state.sessionController.signal]) : state.sessionController.signal;
    }

    async function authFetch(url, options = {}) {
        const headers = new Headers(options.headers || {});
        headers.set('Authorization', `Bearer ${state.token}`);
        const response = await fetch(url, { ...options, headers, signal: combineSignals(options.signal) });
        if (response.status === 401 || response.status === 403) {
            expireSession();
            throw new Error('Session expired');
        }
        return response;
    }

    function clearPolling() {
        if (state.pollInterval !== null) clearInterval(state.pollInterval);
        state.pollInterval = null;
    }

    function resetChatState() {
        clearPolling();
        state.historyController?.abort();
        state.sessionController.abort();
        state.sessionController = new AbortController();
        state.activeCustomerId = null;
        state.activeCustomerPhone = null;
        state.pollInFlight = false;
        state.customers = [];
        state.bubbles.clear();
        state.bubbleSnapshots.clear();
        state.unknownSendsByPhone.clear();
        el['customer-list'].replaceChildren();
        el['chat-messages'].replaceChildren();
        el['active-chat'].classList.add('hidden');
        el['no-chat-selected'].classList.remove('hidden');
    }

    function showLogin(message = '') {
        el['crm-container'].classList.add('hidden');
        el['login-container'].classList.remove('hidden');
        el['login-error'].textContent = message;
        el['login-error'].classList.toggle('hidden', !message);
    }

    function expireSession() {
        localStorage.removeItem('token');
        state.token = null;
        resetChatState();
        showLogin('Your session expired. Please sign in again.');
    }

    function logout() {
        localStorage.removeItem('token');
        state.token = null;
        resetChatState();
        showLogin();
    }

    function makeText(tag, className, value) {
        const node = document.createElement(tag);
        node.className = className;
        node.textContent = value;
        return node;
    }

    function safeDownloadFilename(value, type) {
        const fallback = `whatsapp-${type || 'media'}`;
        const basename = String(value || fallback).replace(/\\/g, '/').split('/').pop();
        return basename.replace(/[\u0000-\u001f\u007f]/g, '_').replace(/^\.+/, '').trim().slice(0, 150) || fallback;
    }

    function renderCustomers() {
        const fragment = document.createDocumentFragment();
        for (const customer of state.customers) {
            const item = document.createElement('button');
            item.type = 'button';
            item.className = `w-full text-left p-4 hover:bg-gray-50 flex flex-col space-y-1 transition ${state.activeCustomerId === customer.id ? 'bg-green-50 hover:bg-green-50' : ''}`;
            item.addEventListener('click', () => openConversation(customer));

            const heading = document.createElement('span');
            heading.className = 'flex justify-between items-baseline';
            heading.append(
                makeText('span', 'font-bold text-gray-800', customer.name || 'Unknown Contact'),
                makeText('span', 'text-xs text-gray-400', customer.last_message_time
                    ? new Date(customer.last_message_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                    : '')
            );
            item.append(
                heading,
                makeText('span', 'text-gray-500 italic text-sm', `+${customer.phone_number}`),
                makeText('span', 'text-xs text-gray-400 truncate mt-1', customer.last_message || 'No history yet')
            );
            fragment.appendChild(item);
        }
        el['customer-list'].replaceChildren(fragment);
    }

    async function loadCustomers() {
        const response = await authFetch('/api/messages/customers');
        if (!response.ok) throw new Error('Could not load customers');
        state.customers = await response.json();
        renderCustomers();
    }

    function bubbleSnapshot(message) {
        return JSON.stringify([
            message.content, message.created_at, message.direction, message.send_status,
            message.delivery_status, message.has_media, message.media_filename, message.media_caption
        ]);
    }

    async function downloadMedia(message) {
        const response = await authFetch(`/api/messages/${message.id}/media`);
        if (!response.ok) {
            const problem = await response.json().catch(() => ({}));
            throw new Error(problem.error || 'Media is no longer available.');
        }
        const blob = await response.blob();
        const objectUrl = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = objectUrl;
        anchor.download = safeDownloadFilename(message.media_filename, message.message_type);
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
    }

    function createBubble(message) {
        const wrap = document.createElement('div');
        wrap.dataset.messageId = String(message.id);
        wrap.className = `flex ${message.direction === 'outbound' ? 'justify-end' : 'justify-start'}`;
        const bubble = document.createElement('div');
        bubble.className = `max-w-md px-4 py-2.5 rounded-2xl shadow-sm text-sm ${message.direction === 'outbound'
            ? 'bg-green-500 text-white rounded-tr-none'
            : 'bg-white text-gray-800 rounded-tl-none border border-gray-100'}`;
        bubble.appendChild(makeText('p', 'whitespace-pre-wrap break-words', message.content || ''));
        if (message.media_caption) bubble.appendChild(makeText('p', 'mt-1 italic opacity-80', message.media_caption));
        if (message.has_media) {
            const button = makeText('button', 'block underline mt-2 font-semibold', message.media_filename || `Download ${message.message_type}`);
            button.type = 'button';
            button.addEventListener('click', async () => {
                button.disabled = true;
                try { await downloadMedia(message); }
                catch (error) { window.alert(error.message); }
                finally { button.disabled = false; }
            });
            bubble.appendChild(button);
        }
        const status = message.direction === 'outbound'
            ? (message.delivery_status || message.send_status || '')
            : '';
        const footer = `${new Date(message.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}${status ? ` · ${status}` : ''}`;
        bubble.appendChild(makeText('span', 'block text-[10px] text-right mt-1 opacity-70', footer));
        wrap.appendChild(bubble);
        return wrap;
    }

    function reconcileMessages(messages, { opening = false, forceBottom = false } = {}) {
        const nearBottom = el['chat-messages'].scrollHeight - el['chat-messages'].scrollTop - el['chat-messages'].clientHeight < 80;
        const scrollTop = el['chat-messages'].scrollTop;
        const anchor = [...el['chat-messages'].children].find(node => node.offsetTop + node.offsetHeight >= scrollTop);
        const anchorId = anchor?.dataset.messageId;
        const anchorOffset = anchor ? anchor.offsetTop - scrollTop : 0;
        if (opening) {
            el['chat-messages'].replaceChildren();
            state.bubbles.clear();
            state.bubbleSnapshots.clear();
        }

        if (state.activeCustomerPhone) {
            state.unknownSendsByPhone.set(
                state.activeCustomerPhone,
                new Set(messages
                    .filter(message => message.direction === 'outbound' && message.send_status === 'unknown')
                    .map(message => message.content || ''))
            );
        }

        for (const message of messages) {
            const id = String(message.id);
            const snapshot = bubbleSnapshot(message);
            const oldNode = state.bubbles.get(id);
            if (!oldNode) {
                const node = createBubble(message);
                state.bubbles.set(id, node);
                state.bubbleSnapshots.set(id, snapshot);
                el['chat-messages'].appendChild(node);
            } else if (state.bubbleSnapshots.get(id) !== snapshot) {
                const node = createBubble(message);
                oldNode.replaceWith(node);
                state.bubbles.set(id, node);
                state.bubbleSnapshots.set(id, snapshot);
            }
        }

        if (opening || forceBottom || nearBottom) {
            el['chat-messages'].scrollTop = el['chat-messages'].scrollHeight;
        } else if (anchorId && state.bubbles.has(anchorId)) {
            el['chat-messages'].scrollTop = state.bubbles.get(anchorId).offsetTop - anchorOffset;
        }
    }

    async function loadChatHistory(customerId, phone, options = {}) {
        const opening = Boolean(options.opening);
        if (opening) {
            state.activeCustomerId = customerId;
            state.activeCustomerPhone = phone;
            renderCustomers();
        }
        state.historyController?.abort();
        const controller = new AbortController();
        state.historyController = controller;
        const requestId = ++state.historyRequestId;

        try {
            const response = await authFetch(`/api/messages/history/${customerId}`, { signal: controller.signal });
            if (!response.ok) throw new Error('Could not load message history');
            const messages = await response.json();
            if (requestId !== state.historyRequestId || customerId !== state.activeCustomerId) return;

            const customer = state.customers.find(item => item.id === customerId);
            if (opening || el['active-customer-name'].value === el['active-customer-name'].dataset.original) {
                el['active-customer-name'].value = customer?.name || 'Unknown Contact';
                el['active-customer-name'].dataset.original = el['active-customer-name'].value;
                el['save-name-btn'].classList.add('hidden');
            }
            el['active-customer-phone'].textContent = `+${phone}`;
            el['no-chat-selected'].classList.add('hidden');
            el['active-chat'].classList.remove('hidden');
            reconcileMessages(messages, options);
        } catch (error) {
            if (error.name !== 'AbortError' && error.message !== 'Session expired') console.error(error);
        }
    }

    function openConversation(customer) {
        loadChatHistory(customer.id, customer.phone_number, { opening: true });
    }

    async function runPoll() {
        if (state.pollInFlight || !state.token) return;
        state.pollInFlight = true;
        try {
            await loadCustomers();
            if (state.activeCustomerId) {
                await loadChatHistory(state.activeCustomerId, state.activeCustomerPhone);
            }
        } catch (error) {
            if (error.name !== 'AbortError' && error.message !== 'Session expired') console.error(error);
        } finally {
            state.pollInFlight = false;
        }
    }

    function showDashboard() {
        clearPolling();
        el['login-container'].classList.add('hidden');
        el['crm-container'].classList.remove('hidden');
        runPoll();
        state.pollInterval = setInterval(runPoll, 4000);
    }

    el['login-form'].addEventListener('submit', async event => {
        event.preventDefault();
        el['login-error'].classList.add('hidden');
        try {
            const response = await fetch('/api/auth/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    email: document.getElementById('login-email').value,
                    password: document.getElementById('login-password').value
                })
            });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'Authentication failed.');
            state.token = data.token;
            localStorage.setItem('token', state.token);
            state.sessionController = new AbortController();
            showDashboard();
        } catch (error) {
            el['login-error'].textContent = error.message === 'Failed to fetch' ? 'Server unreachable.' : error.message;
            el['login-error'].classList.remove('hidden');
        }
    });

    el['logout-btn'].addEventListener('click', logout);

    el['active-customer-name'].addEventListener('input', () => {
        el['save-name-btn'].classList.toggle('hidden', el['active-customer-name'].value === el['active-customer-name'].dataset.original);
    });

    el['save-name-btn'].addEventListener('click', async () => {
        const customerId = state.activeCustomerId;
        const name = el['active-customer-name'].value.trim();
        if (!name || !customerId) return;
        try {
            const response = await authFetch(`/api/messages/customers/${customerId}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name })
            });
            if (!response.ok) throw new Error('Failed to update name.');
            if (customerId === state.activeCustomerId) {
                el['save-name-btn'].classList.add('hidden');
                el['active-customer-name'].dataset.original = name;
            }
            await loadCustomers();
        } catch (error) {
            if (error.message !== 'Session expired') window.alert(error.message);
        }
    });

    el['message-form'].addEventListener('submit', async event => {
        event.preventDefault();
        const customerId = state.activeCustomerId;
        const phone = state.activeCustomerPhone;
        const text = el['message-input'].value.trim();
        if (!text || !phone || !customerId) return;
        if (state.unknownSendsByPhone.get(phone)?.has(text)
            && !window.confirm('The previous delivery outcome is unknown. Send again with a new key and accept duplicate risk?')) return;

        el['send-btn'].disabled = true;
        el['send-feedback'].textContent = 'Sending…';
        const idempotencyKey = crypto.randomUUID();
        try {
            const response = await authFetch('/api/messages/send', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
                body: JSON.stringify({ to: phone, message: text })
            });
            const data = await response.json();
            if (response.status === 502) throw new Error('Meta rejected this message.');
            if (!response.ok) throw new Error(data.error || 'Could not send message.');
            if (el['message-input'].value.trim() === text) el['message-input'].value = '';
            const status = data.data?.send_status;
            if (status === 'unknown') {
                const unknownSends = state.unknownSendsByPhone.get(phone) || new Set();
                unknownSends.add(text);
                state.unknownSendsByPhone.set(phone, unknownSends);
            }
            el['send-feedback'].textContent = response.status === 202
                ? (status === 'unknown' ? 'Outcome unknown—do not retry automatically.' : 'Send is pending.')
                : 'Sent';
            if (customerId === state.activeCustomerId) {
                await loadChatHistory(customerId, phone, { forceBottom: true });
            }
            await loadCustomers();
        } catch (error) {
            if (error.message !== 'Session expired') {
                el['send-feedback'].textContent = error.message;
                window.alert(error.message);
            }
        } finally {
            el['send-btn'].disabled = false;
        }
    });

    if (state.token) showDashboard();
})();
