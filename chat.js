// Website chat. Loaded by home.js on the public pages; the button appears
// only when the server says the chat is on (server/chat.js). Everything
// visitors or the server write is added as text, never as HTML.
(() => {
  const API = window.SENTRYVO_CHAT_API || 'https://api.sentryvo.com';
  const KEY = 'sv_chat';
  const SITE = 'https://www.sentryvo.com/';
  let token = '';
  let lastId = 0;
  let timer = null;
  let sending = false;
  try { token = localStorage.getItem(KEY) || ''; } catch (e) { /* storage blocked */ }

  const el = (tag, props = {}, ...kids) => {
    const n = Object.assign(document.createElement(tag), props);
    n.append(...kids);
    return n;
  };
  const headers = () => ({ 'content-type': 'application/json', ...(token ? { 'x-chat-token': token } : {}) });

  async function call(path, options) {
    const res = await fetch(API + path, { headers: headers(), ...options });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong. Please try again.'), { status: res.status });
    return data;
  }

  const CSS = `
  .svc,.svc *{box-sizing:border-box}
  .svc{font-family:'IBM Plex Sans',system-ui,sans-serif;color:#0B1B33}
  .svc-btn{position:fixed;right:20px;bottom:20px;z-index:60;min-height:52px;padding:0 22px;border:0;border-radius:26px;background:#1D4ED8;color:#fff;font:600 16px 'IBM Plex Sans',system-ui,sans-serif;cursor:pointer;box-shadow:0 10px 30px -8px rgba(10,22,48,.5)}
  .svc-btn:hover{background:#1E40AF}
  .svc-box{position:fixed;right:20px;bottom:20px;z-index:61;width:380px;max-width:calc(100vw - 24px);height:560px;max-height:calc(100vh - 40px);max-height:calc(100dvh - 40px);display:flex;flex-direction:column;background:#fff;border:1px solid #DCE3EC;border-radius:16px;overflow:hidden;box-shadow:0 24px 60px -16px rgba(10,22,48,.45)}
  .svc [hidden],.svc[hidden]{display:none!important}
  .svc-head{display:flex;align-items:center;gap:12px;padding:14px 12px 14px 18px;background:#0A1630;color:#fff}
  .svc-head div{flex:1;min-width:0}
  .svc-head strong{display:block;font-size:17px}
  .svc-head span{font-size:13.5px;color:#C6D0E2}
  .svc-x{width:44px;height:44px;border:0;border-radius:10px;background:transparent;color:#fff;font-size:26px;line-height:1;cursor:pointer}
  .svc-x:hover{background:rgba(255,255,255,.12)}
  .svc-log{flex:1;min-height:0;overflow-y:auto;padding:16px;display:flex;flex-direction:column;gap:10px;background:#F6F8FB}
  .svc-log p{margin:0;max-width:86%;padding:10px 14px;border-radius:12px;font-size:15.5px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;background:#fff;border:1px solid #DCE3EC;align-self:flex-start;color:#0B1B33}
  .svc-log p.me{align-self:flex-end;background:#1D4ED8;border-color:#1D4ED8;color:#fff}
  .svc-log p.owner{border:2px solid #1D4ED8}
  .svc-log p.owner b{display:block;font-size:13px;color:#1D4ED8}
  .svc-log p.err{background:#FDECEC;border-color:#F0B9B9;color:#8A1C1C}
  .svc-log a{color:#1D4ED8;text-decoration:underline}
  .svc-quick{display:flex;flex-wrap:wrap;gap:8px;padding:0 16px 12px;background:#F6F8FB}
  .svc-quick button{min-height:44px;padding:6px 14px;border:1px solid #1D4ED8;border-radius:10px;background:#fff;color:#1D4ED8;font:600 14.5px/1.3 'IBM Plex Sans',system-ui,sans-serif;cursor:pointer;text-align:left}
  .svc-form{display:flex;gap:8px;padding:12px;border-top:1px solid #DCE3EC;margin:0}
  .svc-form textarea{flex:1;min-width:0;height:48px;padding:11px 12px;border:1px solid #8391A7;border-radius:10px;font:400 16px/1.5 'IBM Plex Sans',system-ui,sans-serif;color:#0B1B33;background:#fff;resize:none}
  .svc-form button{min-height:48px;padding:0 18px;border:0;border-radius:10px;background:#1D4ED8;color:#fff;font:600 16px 'IBM Plex Sans',system-ui,sans-serif;cursor:pointer}
  .svc-form button:disabled{opacity:.55;cursor:default}
  .svc-note{margin:0;padding:0 14px 12px;font-size:12.5px;line-height:1.4;color:#5B6B82}
  .svc-note a{color:#1D4ED8;text-decoration:underline}
  .svc :focus-visible{outline:3px solid #F7C47A;outline-offset:2px}
  @media (max-width:520px){.svc-box{right:0;left:0;bottom:0;width:100%;max-width:none;height:85vh;height:85dvh;border-radius:16px 16px 0 0}.svc-btn{right:14px;bottom:14px}}`;

  // Plain text, with addresses on our own site turned into links.
  function addText(node, text) {
    String(text).split(/(https:\/\/www\.sentryvo\.com\/[^\s<>"')]*|support@sentryvo\.com)/).forEach((part) => {
      if (part === 'support@sentryvo.com') return node.append(el('a', { href: 'mailto:' + part, textContent: part }));
      if (!part.startsWith(SITE)) return node.append(part);
      const tail = part.match(/[.,;:!?]+$/)?.[0] || '';
      const href = part.slice(0, part.length - tail.length);
      return node.append(el('a', { href, textContent: href.replace('https://www.', '') }), tail);
    });
    return node;
  }

  function build() {
    document.head.append(el('style', { textContent: CSS }));
    const btn = el('button', { type: 'button', className: 'svc-btn', textContent: 'Ask a question' });
    const close = el('button', { type: 'button', className: 'svc-x', textContent: '×', ariaLabel: 'Close chat' });
    const log = el('div', { className: 'svc-log' });
    log.setAttribute('role', 'log');
    log.setAttribute('aria-live', 'polite');
    const quick = el('div', { className: 'svc-quick' });
    const input = el('textarea', { id: 'svc-input', rows: 1, maxLength: 1000, placeholder: 'Type your question', ariaLabel: 'Your question' });
    const send = el('button', { type: 'submit', textContent: 'Send' });
    const form = el('form', { className: 'svc-form' }, input, send);
    const note = el('p', { className: 'svc-note' }, 'AI answers can be wrong. Don\'t share passwords or card details. ', el('a', { href: '/privacy.html', textContent: 'Privacy' }));
    const box = el('div', { className: 'svc-box', hidden: true, role: 'region', ariaLabel: 'Chat with SentryVo' },
      el('div', { className: 'svc-head' }, el('div', {}, el('strong', { textContent: 'Ask SentryVo' }), el('span', { textContent: 'AI assistant. The owner steps in when needed.' })), close),
      log, quick, form, note);
    document.body.append(el('div', { className: 'svc' }, btn, box));

    const bottom = () => { log.scrollTop = log.scrollHeight; };
    function show(m) {
      if (m.id) { if (m.id <= lastId) return null; lastId = m.id; }
      const p = el('p', { className: m.role === 'visitor' ? 'me' : m.role });
      if (m.role === 'owner') p.append(el('b', { textContent: 'SentryVo owner' }));
      addText(p, m.text);
      log.append(p);
      bottom();
      return p;
    }
    show({ role: 'assistant', text: 'Hello! Ask me about plans, takedowns, refunds or the free scan report. You can write in your own language.' });
    ['Which plan do I need?', 'Can you remove fake Instagram accounts?', 'What is the free scan report?'].forEach((q) => {
      quick.append(el('button', { type: 'button', textContent: q, onclick: () => submit(q) }));
    });

    // Loads earlier messages and the owner's replies.
    async function refresh() {
      if (!token || sending) return;
      try {
        const { messages } = await call('/api/chat/messages?after=' + lastId);
        if (sending) return;
        if (messages.length) quick.hidden = true;
        messages.forEach(show);
      } catch (err) {
        if (err.status === 404) forget();
      }
    }
    function forget() {
      token = '';
      try { localStorage.removeItem(KEY); } catch (e) { /* storage blocked */ }
    }

    async function submit(text) {
      text = text.trim();
      if (!text || sending) return;
      sending = true;
      send.disabled = true;
      quick.hidden = true;
      const mine = show({ role: 'visitor', text });
      const wait = show({ role: 'assistant', text: 'Writing an answer…' });
      if (input.value.trim() === text) input.value = '';
      try {
        const out = await call('/api/chat/messages', { method: 'POST', body: JSON.stringify({ text }) });
        if (out.token) { token = out.token; try { localStorage.setItem(KEY, token); } catch (e) { /* storage blocked */ } }
        wait.remove();
        mine.remove();
        out.messages.forEach(show);
      } catch (err) {
        wait.remove();
        mine.remove();
        show({ role: 'err', text: err.status ? err.message : 'No connection. Please try again, or write to support@sentryvo.com.' });
        if (!input.value) input.value = text;
      } finally {
        sending = false;
        send.disabled = false;
      }
    }

    form.addEventListener('submit', (e) => { e.preventDefault(); submit(input.value); });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(input.value); } });
    const toggle = (open) => {
      box.hidden = !open;
      btn.hidden = open;
      clearInterval(timer);
      if (open) { refresh(); timer = setInterval(() => { if (!document.hidden) refresh(); }, 20000); bottom(); input.focus(); } else btn.focus();
    };
    btn.addEventListener('click', () => toggle(true));
    close.addEventListener('click', () => toggle(false));
    box.addEventListener('keydown', (e) => { if (e.key === 'Escape') toggle(false); });
  }

  call('/api/chat/config').then((c) => { if (c.enabled) build(); }).catch(() => { /* server asleep or old version: no chat */ });
})();
