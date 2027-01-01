/**
 * Website chat: an AI assistant answers visitors' questions, and passes
 * anything about accounts, refunds or complaints to the owner with a
 * suggested reply (admin-chats.html).
 *
 * Off until both CHAT_ENABLED=true and ANTHROPIC_API_KEY are set; until then
 * the chat button doesn't appear on the site.
 *
 * Settings (.env):
 *   CHAT_ENABLED          'true' turns the chat on
 *   ANTHROPIC_API_KEY     from platform.claude.com
 *   CHAT_MODEL            default claude-opus-5-6
 *   CHAT_DAILY_REPLY_CAP  AI answers a day across all visitors (default 100);
 *                         after that, messages go straight to the owner
 *
 * The assistant has no access to customer accounts. Its only tool saves a
 * note for the owner, so nothing a visitor writes can change an account.
 */
const crypto = require('crypto');
const Anthropic = require('@anthropic-ai/sdk');
const rateLimit = require('express-rate-limit');
const db = require('./db');
const { SYSTEM } = require('./chatKnowledge');

const MODEL = process.env.CHAT_MODEL || 'claude-opus-5-6';
const MAX_MESSAGE = 1000;
const MAX_VISITOR_MESSAGES = 30; // per conversation
const HISTORY = 30; // messages sent to the model
const MAX_STEPS = 3; // model calls per answer
const EMAIL = /[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[a-z]{2,}/i;

const dailyCap = () => {
  const n = Number(process.env.CHAT_DAILY_REPLY_CAP);
  return Number.isFinite(n) && n >= 0 && process.env.CHAT_DAILY_REPLY_CAP !== '' ? n : 100;
};
const enabled = () => process.env.CHAT_ENABLED === 'true' && Boolean(process.env.ANTHROPIC_API_KEY);

const TO_OWNER = 'Thanks. I\'ve passed this to the owner, who normally replies within 1 business day. If you haven\'t left an email address yet, please write it here so they can reach you. You can also write to support@sentryvo.com.';
const WAITING = 'Thanks, the owner will see this message too.';

const TOOL = {
  name: 'pass_to_owner',
  description: 'Saves this conversation for the SentryVo owner to answer, and emails the owner. It changes nothing on any account.',
  strict: true,
  input_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['summary', 'suggested_reply', 'name'],
    properties: {
      summary: { type: 'string', description: 'In English: what the visitor needs, in one or two sentences.' },
      suggested_reply: { type: 'string', description: 'A draft reply the owner can check and send, in the visitor\'s language. Do not state anything you don\'t know: write what the owner will look into instead.' },
      name: { type: ['string', 'null'], description: 'The visitor\'s name if they gave one, else null.' },
    },
  },
};

let client = null;
const ai = () => (client ||= new Anthropic({ timeout: 45_000, maxRetries: 1 }));

// Text-only history, oldest first, starting with the visitor.
function toMessages(rows) {
  const list = rows.slice(-HISTORY).map((m) => ({
    role: m.role === 'visitor' ? 'user' : 'assistant',
    content: m.role === 'owner' ? `(Reply from the owner) ${m.body}` : m.body,
  }));
  while (list.length && list[0].role !== 'user') list.shift();
  return list;
}

/**
 * One answer. Returns { text, handoff } where handoff is the tool's input,
 * or null. Throws when the model gives no usable answer; the caller then
 * passes the conversation to the owner.
 */
async function answer(rows) {
  const messages = toMessages(rows);
  let handoff = null;
  for (let step = 0; step < MAX_STEPS; step++) {
    const params = {
      model: MODEL,
      max_tokens: 4000,
      output_config: { effort: 'low' },
      system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
      tools: [TOOL],
      messages,
    };
    // If a safety filter wrongly declines a message, another model answers
    // it in the same request. Haiku models don't support this.
    if (!MODEL.includes('haiku')) {
      params.betas = ['server-side-fallback-2026-07-01'];
      params.fallbacks = 'default';
    }
    const res = await ai().beta.messages.create(params);
    const u = res.usage || {};
    console.log(`Chat answer: ${res.model}, in ${u.input_tokens || 0} (+${u.cache_read_input_tokens || 0} cached, +${u.cache_creation_input_tokens || 0} saved), out ${u.output_tokens || 0}, ${res.stop_reason}`);

    if (res.stop_reason === 'tool_use') {
      messages.push({ role: 'assistant', content: res.content });
      messages.push({
        role: 'user',
        content: res.content.filter((b) => b.type === 'tool_use').map((b) => {
          if (b.name !== TOOL.name) return { type: 'tool_result', tool_use_id: b.id, is_error: true, content: 'Unknown tool' };
          handoff = b.input;
          return { type: 'tool_result', tool_use_id: b.id, content: 'Saved. The owner has been told.' };
        }),
      });
      continue;
    }
    if (res.stop_reason !== 'end_turn') throw new Error(`stopped early: ${res.stop_reason}`);
    const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    if (text) return { text, handoff };
    if (handoff) return { text: TO_OWNER, handoff };
    throw new Error('empty answer');
  }
  if (handoff) return { text: TO_OWNER, handoff };
  throw new Error('too many steps');
}

const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim().slice(0, max);
const publicMessage = (m) => ({ id: m.id, role: m.role, text: m.body });

function register(app, { checkAdminKey }) {
  const busy = new Set(); // conversations being answered right now
  const limiter = rateLimit({
    windowMs: 10 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false,
    message: { error: 'That\'s a lot of messages in a short time. Please wait a few minutes, or write to support@sentryvo.com.' },
  });
  const readLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 300, standardHeaders: true, legacyHeaders: false, message: { error: 'Please wait a moment.' } });

  const find = async (req) => {
    const token = String(req.get('x-chat-token') || '');
    return /^[a-f0-9]{64}$/.test(token) ? db.getChatByTokenHash(hash(token)) : null;
  };

  // Marks a conversation as needing the owner; emails them only the first
  // time, not for every further message.
  async function needOwner(chat, details) {
    const updated = await db.setChatNeedsReply(chat.id, details);
    if (chat.status === 'needs_reply') return;
    const messages = await db.listChatMessages(chat.id);
    require('./emailReport').sendChatAlertEmail(updated, messages)
      .catch((e) => console.error(`Chat #${chat.id}: alert email failed (the chat is saved):`, e.message));
  }

  app.get('/api/chat/config', (req, res) => res.json({ enabled: enabled() }));

  app.get('/api/chat/messages', readLimiter, async (req, res) => {
    try {
      const chat = await find(req);
      if (!chat) return res.status(404).json({ error: 'Conversation not found' });
      const after = Number.parseInt(req.query.after, 10) || 0;
      const rows = (await db.listChatMessages(chat.id)).filter((m) => m.id > after);
      res.json({ messages: rows.map(publicMessage) });
    } catch (err) {
      console.error('Chat read error:', err.message);
      res.status(500).json({ error: 'Could not load the chat.' });
    }
  });

  app.post('/api/chat/messages', limiter, async (req, res) => {
    if (!enabled()) return res.status(503).json({ error: 'The chat is not available right now. Please write to support@sentryvo.com.' });
    let chat = null;
    try {
      const text = clean(req.body?.text, MAX_MESSAGE);
      if (!text) return res.status(400).json({ error: 'Write a message first.' });

      chat = await find(req);
      let token = null;
      if (!chat) {
        token = crypto.randomBytes(32).toString('hex');
        chat = await db.createChat(hash(token));
      }
      if (busy.has(chat.id)) { chat = null; return res.status(429).json({ error: 'One moment, I\'m still answering your last message.' }); }
      busy.add(chat.id);

      const before = await db.listChatMessages(chat.id);
      if (before.filter((m) => m.role === 'visitor').length >= MAX_VISITOR_MESSAGES) {
        return res.status(429).json({ error: 'This chat has reached its limit. Please write to support@sentryvo.com and we\'ll carry on there.' });
      }
      const mine = await db.addChatMessage(chat.id, 'visitor', text);
      const typedEmail = text.match(EMAIL)?.[0].replace(/\.+$/, '').slice(0, 200) || null;
      if (typedEmail) await db.setChatEmail(chat.id, typedEmail);

      let reply;
      if (before.some((m) => m.role === 'owner')) {
        // A person has joined: the AI stays out from here on.
        await needOwner(chat, {});
        reply = WAITING;
      } else if (!(await db.reserveChatReply(dailyCap()))) {
        await needOwner(chat, { summary: 'The AI\'s daily limit was reached, so this wasn\'t answered.' });
        reply = TO_OWNER;
      } else {
        try {
          const out = await answer([...before, mine]);
          reply = out.text;
          if (out.handoff) {
            await needOwner(chat, {
              summary: clean(out.handoff.summary, 1000),
              suggestedReply: clean(out.handoff.suggested_reply, 4000),
              name: clean(out.handoff.name, 120) || null,
            });
          }
        } catch (err) {
          console.error(`Chat #${chat.id}: no AI answer (${err.status || ''} ${err.message})`);
          await needOwner(chat, { summary: 'The AI could not answer this.' });
          reply = TO_OWNER;
        }
      }
      const saved = await db.addChatMessage(chat.id, 'assistant', reply);
      res.json({ token, messages: [publicMessage(mine), publicMessage(saved)] });
    } catch (err) {
      console.error('Chat error:', err.message);
      res.status(500).json({ error: 'Something went wrong. Please try again, or write to support@sentryvo.com.' });
    } finally {
      if (chat) busy.delete(chat.id);
    }
  });

  // ---- Admin (admin-chats.html) ----
  const admin = (fn) => async (req, res) => {
    if (!checkAdminKey(req, res)) return;
    try { await fn(req, res); } catch (err) {
      console.error('Chat admin error:', err.message);
      res.status(500).json({ error: 'Could not do that. Please try again.' });
    }
  };
  const byId = async (req, res) => {
    const id = Number(req.params.id);
    const chat = Number.isInteger(id) && id > 0 && id < 2 ** 31 ? await db.getChat(id) : null;
    if (!chat) res.status(404).json({ error: 'Chat not found' });
    return chat;
  };

  app.get('/api/admin/chats', admin(async (req, res) => {
    res.json({ enabled: enabled(), model: MODEL, cap: dailyCap(), ...(await db.chatStats()), chats: await db.listChats() });
  }));

  app.post('/api/admin/chats/:id/reply', admin(async (req, res) => {
    const chat = await byId(req, res);
    if (!chat) return;
    const text = clean(req.body?.text, 4000);
    if (!text) return res.status(400).json({ error: 'Write a reply first.' });
    await db.addChatMessage(chat.id, 'owner', text);
    await db.setChatStatus(chat.id, 'answered');
    let emailed = false;
    if (chat.email) {
      try { await require('./emailReport').sendChatReplyEmail(chat, text); emailed = true; } catch (err) {
        console.error(`Chat #${chat.id}: reply email failed:`, err.message);
      }
    }
    res.json({ ok: true, emailed, hasEmail: Boolean(chat.email) });
  }));

  app.post('/api/admin/chats/:id/close', admin(async (req, res) => {
    const chat = await byId(req, res);
    if (!chat) return;
    await db.setChatStatus(chat.id, 'closed');
    res.json({ ok: true });
  }));

  app.post('/api/admin/chats/:id/delete', admin(async (req, res) => {
    const chat = await byId(req, res);
    if (!chat) return;
    await db.deleteChat(chat.id);
    res.json({ ok: true });
  }));
}

module.exports = { register, answer, enabled };
