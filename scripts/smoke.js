/**
 * Offline smoke tests: `npm run check`.
 *
 * No network, no credentials, no AI calls - just the logic that decides what
 * gets answered and how events are routed. Run this after every change.
 */
import assert from 'node:assert/strict';
import { ChannelType } from 'discord.js';

const { loadConfig, validateConfig } = await import('../src/config.js');
const { createTaskQueue } = await import('../src/bus.js');
const { Memory } = await import('../src/memory.js');
const { chunk, normalizeSubject, textToHtml, htmlToText, backoffDelay } = await import('../src/util.js');
const {
  classifyEmail,
  cleanReplyBody,
  replySubject,
  stripQuotedHistory,
  resolveReplyRecipient,
} = await import('../src/email.js');
const { classifyMessage, stripBotMention, isDm, createRateLimiter, DISCORD_ALLOWED_MENTIONS } = await import('../src/discord.js');
const { buildStatus, startHealthServer, publicStatus, canViewDetailedStatus } = await import('../src/health.js');
const { buildRawMessage, resolveSendMode, sendModeWarning } = await import('../src/mailer.js');

let passed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`FAIL  ${name}\n      ${error.message}`);
    process.exitCode = 1;
  }
};

const baseEnv = {
  GMAIL_USER: 'Owner@Example.com',
  GMAIL_APP_PASSWORD: 'abcdefghijklmnop',
  DISCORD_TOKEN: 'discord-token',
  AI_API_KEY: 'sk-test',
};

const cfg = loadConfig(baseEnv);

const fakeHeaders = (map = {}) => ({
  get: (name) => map[name.toLowerCase()] ?? null,
});

const email = (overrides = {}) => ({
  from: { value: [{ address: 'friend@example.com', name: 'Friend' }] },
  subject: 'Question about the invoice',
  date: new Date(),
  references: undefined,
  messageId: '<abc@mail.gmail.com>',
  headers: fakeHeaders(),
  ...overrides,
});

console.log('\nconfig');
await test('valid config reports no problems', () => {
  assert.deepEqual(validateConfig(cfg), []);
});
await test('missing credentials are reported', () => {
  const problems = validateConfig(loadConfig({}));
  assert.equal(problems.length, 4);
  assert.ok(problems.some((p) => p.includes('GMAIL_USER')));
  assert.ok(problems.some((p) => p.includes('DISCORD_TOKEN')));
  assert.ok(problems.some((p) => p.includes('AI_API_KEY')));
});
await test('wrong-length app password is caught', () => {
  const problems = validateConfig(loadConfig({ ...baseEnv, GMAIL_APP_PASSWORD: 'short' }));
  assert.ok(problems.some((p) => p.includes('16 characters')));
});
await test('local AI endpoint does not require an API key', () => {
  const env = { ...baseEnv, AI_API_KEY: '', AI_BASE_URL: 'http://127.0.0.1:11434/v1' };
  assert.deepEqual(validateConfig(loadConfig(env)), []);
});
await test('booleans and lists parse from env strings', () => {
  const custom = loadConfig({ ...baseEnv, EMAIL_AUTO_SEND: 'false', DISCORD_ALLOWED_CHANNEL_IDS: '1, 2 ,3' });
  assert.equal(custom.email.autoSend, false);
  assert.deepEqual(custom.discord.allowedChannelIds, ['1', '2', '3']);
});

console.log('\nemail filters');
await test('a normal email is answered', () => {
  assert.equal(classifyEmail(email(), cfg).skip, false);
});
await test('own address is never answered (loop guard)', () => {
  const self = email({ from: { value: [{ address: 'owner@example.com' }] } });
  assert.equal(classifyEmail(self, cfg).reason, 'from-self');
});
await test('auto-submitted mail is skipped', () => {
  const auto = email({ headers: fakeHeaders({ 'auto-submitted': 'auto-replied' }) });
  assert.equal(classifyEmail(auto, cfg).reason, 'auto-submitted:auto-replied');
});
await test('mailing lists and bulk mail are skipped', () => {
  assert.equal(classifyEmail(email({ headers: fakeHeaders({ 'list-unsubscribe': '<mailto:x>' }) }), cfg).reason, 'mailing-list');
  assert.equal(classifyEmail(email({ headers: fakeHeaders({ precedence: 'bulk' }) }), cfg).reason, 'precedence:bulk');
});
await test('no-reply senders are skipped', () => {
  const nr = email({ from: { value: [{ address: 'no-reply@shop.com' }] } });
  assert.equal(classifyEmail(nr, cfg).reason, 'no-reply-address');
});
await test('old mail is skipped', () => {
  const old = email({ date: new Date(Date.now() - 6 * 60 * 60 * 1000) });
  assert.match(classifyEmail(old, cfg).reason, /^too-old:/);
});
await test('allowlist blocks everyone else', () => {
  const strict = loadConfig({ ...baseEnv, EMAIL_ALLOWED_SENDERS: 'boss@work.com' });
  assert.equal(classifyEmail(email(), strict).reason, 'not-in-allowlist');
  assert.equal(classifyEmail(email({ from: { value: [{ address: 'boss@work.com' }] } }), strict).skip, false);
});

console.log('\nemail formatting');
await test('reply subject gets exactly one Re:', () => {
  assert.equal(replySubject('Hello'), 'Re: Hello');
  assert.equal(replySubject('Re: Hello'), 'Re: Hello');
  assert.equal(replySubject(''), 'Re: your message');
});
await test('quoted history is stripped to save tokens', () => {
  const body = 'Thanks, that works for me.\n\nOn Mon, Jan 1 2024 at 10:00, Sam <sam@x.com> wrote:\n> original question\n> more';
  assert.equal(stripQuotedHistory(body), 'Thanks, that works for me.');
});
await test('model artefacts are removed from reply bodies', () => {
  assert.equal(cleanReplyBody('Subject: Re: hi\n\nHere is the answer.\n\n---\n'), 'Here is the answer.');
});
await test('subject normalisation groups threads', () => {
  assert.equal(normalizeSubject('Re: Fwd: [3] Invoice'), normalizeSubject('Invoice'));
  assert.equal(normalizeSubject('AW: Re: Invoice'), 'invoice');
  assert.equal(normalizeSubject('Report: quarterly numbers'), 'report: quarterly numbers');
});

console.log('\nreply recipient confinement');
const withReplyTo = (address) => email({ replyTo: { value: [{ address }] } });
await test('a differing Reply-To is ignored by default (no third-party spam relay)', () => {
  const r = resolveReplyRecipient(withReplyTo('victim@example.com'), cfg);
  assert.equal(r.to, 'friend@example.com');
  assert.equal(r.honoredReplyTo, false);
  assert.equal(r.reason, 'reply-to-not-enabled');
});
await test('Reply-To matching the sender is used as-is', () => {
  const r = resolveReplyRecipient(withReplyTo('Friend@Example.com'), cfg);
  assert.equal(r.to, 'friend@example.com');
});
await test('opted-in Reply-To is honoured for a normal address', () => {
  const optIn = loadConfig({ ...baseEnv, EMAIL_HONOR_REPLY_TO: 'true' });
  const r = resolveReplyRecipient(withReplyTo('Assistant@Example.com'), optIn);
  assert.equal(r.to, 'assistant@example.com');
  assert.equal(r.honoredReplyTo, true);
});
await test('opted-in Reply-To still cannot target self, ignored, no-reply or non-allowlisted addresses', () => {
  const optIn = loadConfig({ ...baseEnv, EMAIL_HONOR_REPLY_TO: 'true', EMAIL_IGNORED_SENDERS: 'blocked@example.com' });
  for (const target of ['owner@example.com', 'blocked@example.com', 'no-reply@shop.com', 'not an address', 'a@b.com, c@d.com']) {
    const r = resolveReplyRecipient(withReplyTo(target), optIn);
    assert.equal(r.to, 'friend@example.com', target);
    assert.equal(r.honoredReplyTo, false, target);
  }
  const allowlisted = loadConfig({ ...baseEnv, EMAIL_HONOR_REPLY_TO: 'true', EMAIL_ALLOWED_SENDERS: 'friend@example.com' });
  assert.equal(resolveReplyRecipient(withReplyTo('victim@example.com'), allowlisted).to, 'friend@example.com');
});
await test('multiple differing Reply-To addresses fail closed to the sender', () => {
  const optIn = loadConfig({ ...baseEnv, EMAIL_HONOR_REPLY_TO: 'true' });
  const parsed = email({ replyTo: { value: [{ address: 'a@example.com' }, { address: 'b@example.com' }] } });
  assert.equal(resolveReplyRecipient(parsed, optIn).to, 'friend@example.com');
});

console.log('\ndiscord rules');
const botId = '999';
const dmMessage = (overrides = {}) => ({
  author: { id: '1', username: 'sam', bot: false },
  channel: { id: 'dm-1', type: ChannelType.DM },
  content: 'hello there',
  mentions: { users: { has: () => false } },
  system: false,
  ...overrides,
});
const guildMessage = (overrides = {}) => ({
  author: { id: '1', username: 'sam', bot: false },
  channel: { id: 'chan-1', type: ChannelType.GuildText, name: 'general' },
  content: `<@${botId}> are you there?`,
  mentions: { users: { has: (id) => id === botId } },
  system: false,
  ...overrides,
});

await test('direct messages are answered', () => {
  assert.equal(classifyMessage(dmMessage(), { config: cfg, botUserId: botId }).respond, true);
  assert.equal(isDm(dmMessage().channel), true);
});
await test('unmentioned channel messages are ignored', () => {
  const msg = guildMessage({ content: 'just chatting', mentions: { users: { has: () => false } } });
  assert.equal(classifyMessage(msg, { config: cfg, botUserId: botId }).reason, 'no-mention');
});
await test('mentioned channel messages are answered', () => {
  assert.equal(classifyMessage(guildMessage(), { config: cfg, botUserId: botId }).respond, true);
});
await test('bots and self are ignored (loop guard)', () => {
  assert.equal(classifyMessage(dmMessage({ author: { id: '2', bot: true } }), { config: cfg, botUserId: botId }).reason, 'author-is-bot');
  assert.equal(classifyMessage(dmMessage({ author: { id: botId, bot: false } }), { config: cfg, botUserId: botId }).reason, 'from-self');
});
await test('channel allowlist is enforced', () => {
  const strict = loadConfig({ ...baseEnv, DISCORD_ALLOWED_CHANNEL_IDS: 'other' });
  assert.equal(classifyMessage(guildMessage(), { config: strict, botUserId: botId }).reason, 'channel-not-allowed');
});
await test('mentions are stripped from the prompt', () => {
  assert.equal(stripBotMention(`<@${botId}> hi <@!${botId}> there`, botId), 'hi there');
});
await test('per-channel rate limiter stops bursts', () => {
  const limit = createRateLimiter(2);
  assert.equal(limit('c'), true);
  assert.equal(limit('c'), true);
  assert.equal(limit('c'), false);
  assert.equal(limit('other'), true);
});

await test('AI replies cannot ping @everyone, roles or users', () => {
  assert.deepEqual(DISCORD_ALLOWED_MENTIONS.parse, []);
  assert.equal(DISCORD_ALLOWED_MENTIONS.repliedUser, false);
});

console.log('\nevent queue (the zero-token trigger)');
await test('events are handled once, duplicates dropped', async () => {
  const q = createTaskQueue({ concurrency: 2 });
  let runs = 0;
  const task = { id: 'e1', key: 'k', source: 'test', run: async () => { runs += 1; } };
  await q.push(task);
  await q.push(task);
  assert.equal(runs, 1);
  assert.equal(q.stats.duplicates, 1);
  q.stop();
});
await test('same-thread events stay ordered', async () => {
  const q = createTaskQueue({ concurrency: 4 });
  const order = [];
  const slow = { id: 'a', key: 'thread', source: 'test', run: async () => { await new Promise((r) => setTimeout(r, 40)); order.push('a'); } };
  const fast = { id: 'b', key: 'thread', source: 'test', run: async () => { order.push('b'); } };
  await Promise.all([q.push(slow), q.push(fast)]);
  assert.deepEqual(order, ['a', 'b']);
  q.stop();
});
await test('concurrency limit is respected', async () => {
  const q = createTaskQueue({ concurrency: 1 });
  let running = 0;
  let peak = 0;
  const job = (id) => ({ id, key: id, source: 'test', run: async () => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 10));
    running -= 1;
  } });
  await Promise.all([q.push(job('1')), q.push(job('2')), q.push(job('3'))]);
  assert.equal(peak, 1);
  assert.equal(q.stats.completed, 3);
  q.stop();
});
await test('a failing task does not break the chain', async () => {
  const q = createTaskQueue({ concurrency: 1, logger: { error: () => {}, debug: () => {} } });
  let reached = false;
  await q.push({ id: 'bad', key: 'k', source: 'test', run: async () => { throw new Error('boom'); } });
  await q.push({ id: 'good', key: 'k', source: 'test', run: async () => { reached = true; } });
  assert.equal(reached, true);
  assert.equal(q.stats.failed, 1);
  q.stop();
});

console.log('\nmemory + helpers');
await test('memory keeps only the newest turns', () => {
  const memory = new Memory({ maxTurns: 2 });
  for (let i = 0; i < 10; i += 1) memory.append('k', i % 2 ? 'assistant' : 'user', `message ${i}`);
  assert.equal(memory.get('k').length, 4);
  assert.equal(memory.get('k').at(-1).content, 'message 9');
});
await test('memory prunes idle buckets', () => {
  const memory = new Memory({ ttlMs: 0 });
  memory.append('k', 'user', 'hi');
  memory.prune(Date.now() + 1);
  assert.equal(memory.size, 0);
});
await test('chunking respects the discord limit', () => {
  const parts = chunk('x'.repeat(4500), 1900);
  assert.equal(parts.length, 3);
  assert.ok(parts.every((p) => p.length <= 1900));
});
await test('reply text becomes html safely', () => {
  assert.equal(textToHtml('a <b>'), '<p>a &lt;b&gt;</p>');
  assert.equal(htmlToText('<p>Hello<br>world</p>'), 'Hello\nworld');
});
await test('backoff grows but stays capped', () => {
  assert.ok(backoffDelay(0, 1000, 60000) <= 1200);
  assert.ok(backoffDelay(9, 1000, 60000) <= 60000);
});

console.log('\nmail sending');
const oauthEnv = {
  ...baseEnv,
  GOOGLE_CLIENT_ID: 'client-id',
  GOOGLE_CLIENT_SECRET: 'client-secret',
  GOOGLE_REFRESH_TOKEN: 'refresh-token',
};
await test('auto mode uses the Gmail API when oauth credentials exist', () => {
  assert.equal(resolveSendMode(loadConfig(oauthEnv)), 'gmail-api');
});
await test('auto mode falls back to SMTP with only an app password', () => {
  assert.equal(resolveSendMode(cfg), 'smtp');
});
await test('explicit mode always wins', () => {
  assert.equal(resolveSendMode(loadConfig({ ...oauthEnv, MAIL_SEND_MODE: 'smtp' })), 'smtp');
});
await test('gmail-api mode without credentials is a config error', () => {
  const problems = validateConfig(loadConfig({ ...baseEnv, MAIL_SEND_MODE: 'gmail-api' }));
  assert.ok(problems.some((p) => p.includes('GOOGLE_REFRESH_TOKEN')));
});
await test('running SMTP on Render free is flagged loudly', () => {
  const warning = sendModeWarning(cfg, { RENDER: 'true' });
  assert.match(warning, /blocks outbound ports/);
  assert.equal(sendModeWarning(loadConfig(oauthEnv), { RENDER: 'true' }), null);
});
await test('raw messages carry threading and auto-reply headers', async () => {
  const raw = (await buildRawMessage({
    from: '"Agent" <me@gmail.com>',
    to: 'friend@example.com',
    subject: 'Re: hello',
    text: 'Sure, sounds good.',
    inReplyTo: '<abc@mail.gmail.com>',
    references: '<abc@mail.gmail.com>',
    headers: { 'Auto-Submitted': 'auto-replied' },
  })).toString();
  assert.match(raw, /In-Reply-To: <abc@mail\.gmail\.com>/);
  assert.match(raw, /References: <abc@mail\.gmail\.com>/);
  assert.match(raw, /Auto-Submitted: auto-replied/);
  assert.match(raw, /Sure, sounds good\./);
  assert.match(raw, /text\/html/);
});

console.log('\nstatus report');
await test('status output is serialisable and complete', () => {
  const status = buildStatus({
    stats: { email: { seen: 1, replied: 1 }, discord: { messages: 2, replies: 1 } },
    queue: { stats: { accepted: 1, completed: 1 }, depth: 0 },
    llm: { config: cfg, stats: { calls: 1, failures: 0, tokensIn: 10, tokensOut: 5, budgetSkips: 0 }, tokensToday: 15, budget: 0 },
    memory: new Memory(),
    email: { connected: true, lastUid: 42 },
    discord: { ready: true, tag: 'bot#1234' },
    startedAt: Date.now() - 1000,
  });
  const json = JSON.parse(JSON.stringify(status));
  assert.equal(json.discord.ready, true);
  assert.equal(json.imap.lastUid, 42);
  assert.equal(json.ai.tokensToday, 15);
});
await test('status reports degraded when nothing is connected', () => {
  const status = buildStatus({
    stats: {},
    queue: { stats: {}, depth: 0 },
    llm: { config: cfg, stats: {}, tokensToday: 0, budget: 0 },
    memory: new Memory(),
    email: { connected: false },
    discord: { ready: false },
    startedAt: Date.now(),
  });
  assert.equal(status.status, 'degraded');
});


console.log('\nhealth endpoint privacy');
const detailedStatus = {
  status: 'ok',
  discord: { ready: true, tag: 'helper#1234', lastError: 'secret-ish detail' },
  imap: { connected: true, mailbox: 'INBOX' },
  ai: { model: 'gpt-test', tokensToday: 42 },
};
const withHealthServer = async (env, status, fn) => {
  const server = startHealthServer({
    config: loadConfig({ ...baseEnv, PORT: '0', HOST: '127.0.0.1', ...env }),
    logger: { info() {}, error() {} },
    getStatus: () => status,
  });
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
};
await test('public status body carries no operator detail', () => {
  assert.deepEqual(publicStatus(detailedStatus), { status: 'ok' });
  assert.deepEqual(publicStatus({ status: 'anything-else' }), { status: 'degraded' });
});
await test('remote-style request without the token gets only the minimal body', async () => {
  // A token is configured, so even this loopback test client must present it:
  // unauthenticated, wrong-token and query-string-token requests all stay minimal.
  const token = 'test-status-token-0123456789';
  await withHealthServer({ STATUS_TOKEN: token }, detailedStatus, async (base) => {
    for (const init of [{}, { headers: { authorization: 'Bearer wrong-token-value-000' } }]) {
      const res = await fetch(`${base}/healthz`, init);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { status: 'ok' });
    }
    const viaQuery = await fetch(`${base}/healthz?token=${token}`);
    assert.deepEqual(await viaQuery.json(), { status: 'ok' }, 'query-string token must not unlock detail');
    const root = await (await fetch(`${base}/`)).text();
    assert.ok(!root.includes('helper#1234') && !root.includes(token));
  });
});
await test('valid STATUS_TOKEN header unlocks the detailed status', async () => {
  const token = 'test-status-token-0123456789';
  await withHealthServer({ STATUS_TOKEN: token }, detailedStatus, async (base) => {
    for (const headers of [{ authorization: `Bearer ${token}` }, { 'x-status-token': token }]) {
      const res = await fetch(`${base}/status`, { headers });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.discord.tag, 'helper#1234');
      assert.equal(body.ai.tokensToday, 42);
    }
  });
});
await test('without a token, detail is loopback-only and forwarded headers are ignored', async () => {
  await withHealthServer({}, detailedStatus, async (base) => {
    const local = await (await fetch(`${base}/healthz`)).json();
    assert.equal(local.discord.tag, 'helper#1234', 'local curl keeps working');
  });
  const remote = { headers: { 'x-forwarded-for': '127.0.0.1' }, socket: { remoteAddress: '203.0.113.9' } };
  assert.equal(canViewDetailedStatus(remote, loadConfig(baseEnv)), false);
  const v4mapped = { headers: {}, socket: { remoteAddress: '::ffff:127.0.0.1' } };
  assert.equal(canViewDetailedStatus(v4mapped, loadConfig(baseEnv)), true);
});
await test('strict /status code and method handling survive the privacy gate', async () => {
  await withHealthServer({ STATUS_TOKEN: 'test-status-token-0123456789' }, { ...detailedStatus, status: 'degraded' }, async (base) => {
    assert.equal((await fetch(`${base}/healthz`)).status, 200, 'healthz stays 200 for Render');
    const strict = await fetch(`${base}/status`);
    assert.equal(strict.status, 503);
    assert.deepEqual(await strict.json(), { status: 'degraded' });
    assert.equal((await fetch(`${base}/healthz`, { method: 'POST' })).status, 405);
    const head = await fetch(`${base}/healthz`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
  });
});
await test('a too-short STATUS_TOKEN is a config error, a long one is fine', () => {
  const short = validateConfig(loadConfig({ ...baseEnv, STATUS_TOKEN: 'short' }));
  assert.ok(short.some((problem) => problem.includes('STATUS_TOKEN')));
  assert.deepEqual(validateConfig(loadConfig({ ...baseEnv, STATUS_TOKEN: 'a-long-random-status-token' })), []);
});

console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}\n`);
