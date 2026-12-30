/**
 * Gmail side.
 *
 * HOW IT AVOIDS WASTING TOKENS:
 *   The IMAP connection sits in IDLE. Gmail pushes an "exists" notification the
 *   moment a new mail lands, so no polling loop and no AI call happens until a
 *   real email arrives. A slow safety-net poll (no tokens) covers dropped
 *   connections.
 *
 * HOW IT SENDS INSTANTLY WITHOUT DRAFTS:
 *   Replies are handed to the mailer (SMTP or Gmail API, see src/mailer.js) and
 *   transmitted as soon as the AI finishes writing them. There is no draft step
 *   anywhere - nothing is ever saved for you to send later.
 *
 * LOOP PROTECTION: never answers itself, other auto-responders, mailing lists,
 * no-reply addresses, or a thread more than N times per hour.
 */
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { buildEmailSystemPrompt } from './llm.js';
import { createMailer } from './mailer.js';
import { backoffDelay, htmlToText, normalizeSubject, truncate } from './util.js';

const SELF_LOCAL_PARTS = /^(no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|bounce|notifications?|newsletter|support-noreply|alerts?)@/i;

export function extractAddress(parsed) {
  const from = parsed?.from?.value?.[0];
  return (from?.address ?? '').trim().toLowerCase();
}

export function extractName(parsed) {
  const from = parsed?.from?.value?.[0];
  return (from?.name ?? '').trim() || extractAddress(parsed);
}

/** Cuts quoted history and signatures - the biggest, cheapest token saving. */
export function stripQuotedHistory(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const kept = [];
  let quotedRun = 0;
  for (const line of lines) {
    if (/^\s*On .{5,120}\bwrote:\s*$/i.test(line)) break;
    if (/^\s*-{2,}\s*(original message|forwarded message)\s*-{2,}\s*$/i.test(line)) break;
    if (/^\s*_{5,}\s*$/.test(line)) break;
    if (/^\s*>/.test(line)) {
      quotedRun += 1;
      if (quotedRun >= 3) break;
      continue;
    }
    quotedRun = 0;
    kept.push(line);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Local, token-free filters. Returns `{ skip: true, reason }` when the message
 * should be ignored. Pure function so it can be unit tested.
 */
export function classifyEmail(parsed, cfg, { now = Date.now() } = {}) {
  const from = extractAddress(parsed);
  const self = cfg.email.user.toLowerCase();
  const headers = parsed.headers;

  if (!from) return { skip: true, reason: 'no-sender', from };
  if (from === self) return { skip: true, reason: 'from-self', from };

  if (cfg.email.allowedSenders.length && !cfg.email.allowedSenders.includes(from)) {
    return { skip: true, reason: 'not-in-allowlist', from };
  }
  if (cfg.email.ignoredSenders.includes(from)) return { skip: true, reason: 'ignored-sender', from };

  if (cfg.email.ignoreAutoSubmitted) {
    const autoSubmitted = String(headers.get('auto-submitted') ?? '').toLowerCase();
    if (autoSubmitted && autoSubmitted !== 'no') {
      return { skip: true, reason: `auto-submitted:${autoSubmitted}`, from };
    }
    if (headers.get('x-autoreply') || headers.get('x-autorespond')) {
      return { skip: true, reason: 'auto-responder-header', from };
    }
  }

  if (cfg.email.ignoreBulk) {
    const precedence = String(headers.get('precedence') ?? '').toLowerCase();
    if (['bulk', 'list', 'junk', 'auto_reply'].includes(precedence)) {
      return { skip: true, reason: `precedence:${precedence}`, from };
    }
    if (headers.get('list-id') || headers.get('list-unsubscribe')) {
      return { skip: true, reason: 'mailing-list', from };
    }
    if (headers.get('x-campaign-id') || headers.get('feedback-id')) {
      return { skip: true, reason: 'bulk-marketing', from };
    }
  }

  if (SELF_LOCAL_PARTS.test(from)) return { skip: true, reason: 'no-reply-address', from };

  const sentAt = parsed.date ? new Date(parsed.date).getTime() : NaN;
  if (Number.isFinite(sentAt) && cfg.email.maxAgeMinutes > 0) {
    const ageMinutes = (now - sentAt) / 60_000;
    if (ageMinutes > cfg.email.maxAgeMinutes) {
      return { skip: true, reason: `too-old:${Math.round(ageMinutes)}m`, from };
    }
  }

  return { skip: false, from };
}

const PLAIN_ADDRESS = /^[^\s@<>,;:"\\\[\]()]+@[^\s@<>,;:"\\\[\]()]+\.[^\s@<>,;:"\\\[\]()]+$/;

/**
 * Decides where an email reply may be sent.
 *
 * `From` passed classifyEmail's allow/ignore checks; a `Reply-To` header is
 * sender-controlled and passed none of them, so honouring a differing one by
 * default would let any sender aim AI-generated mail at a third party
 * (bypassing the allowlist, ignore list and no-reply guard). Fail closed:
 * reply to From unless EMAIL_HONOR_REPLY_TO=true, and even then only to a
 * single plain address that passes the same recipient checks.
 */
export function resolveReplyRecipient(parsed, cfg) {
  const from = extractAddress(parsed);
  const candidates = [
    ...new Set(
      (parsed?.replyTo?.value ?? [])
        .map((entry) => String(entry?.address ?? '').trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  const differing = candidates.filter((address) => address !== from);
  if (!differing.length) return { to: from, honoredReplyTo: false, reason: 'from' };
  if (differing.length > 1) return { to: from, honoredReplyTo: false, reason: 'reply-to-ambiguous' };
  if (!cfg.email.honorReplyTo) {
    return { to: from, honoredReplyTo: false, reason: 'reply-to-not-enabled' };
  }
  const target = differing[0];
  const rejected =
    !PLAIN_ADDRESS.test(target) ||
    target === cfg.email.user.toLowerCase() ||
    cfg.email.ignoredSenders.includes(target) ||
    SELF_LOCAL_PARTS.test(target) ||
    (cfg.email.allowedSenders.length > 0 && !cfg.email.allowedSenders.includes(target));
  if (rejected) return { to: from, honoredReplyTo: false, reason: 'reply-to-rejected' };
  return { to: target, honoredReplyTo: true, reason: 'reply-to' };
}

export function replySubject(subject) {
  const base = String(subject ?? '').trim() || 'your message';
  return /^re\s*:/i.test(base) ? base : `Re: ${base}`;
}

/** Removes artefacts models sometimes add even when told not to. */
export function cleanReplyBody(text) {
  return String(text ?? '')
    .replace(/^\s*(subject|to|from)\s*:.*$/gim, '')
    .replace(/^\s*---+\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function buildEmailPrompt({ parsed, body, threadKey, backlog = false }) {
  const attachments = (parsed.attachments ?? []).map((a) => a.filename ?? 'unnamed file');
  return [
    'New email received. Write the reply that should be sent back.',
    '',
    `From: ${extractName(parsed)} <${extractAddress(parsed)}>`,
    `Subject: ${parsed.subject ?? '(no subject)'}`,
    `Date: ${parsed.date ? new Date(parsed.date).toISOString() : 'unknown'}`,
    `Thread: ${threadKey}`,
    backlog ? 'Note: this message arrived while the agent was offline.' : '',
    attachments.length ? `Attachments present (you cannot read their contents): ${attachments.join(', ')}` : '',
    '',
    'Email body:',
    body || '(empty body)',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

export function startEmailWatcher({ config, logger, queue, llm, memory, store, stats }) {
  const state = {
    connected: false,
    idle: false,
    mailbox: null,
    lastUid: Number(store.data.email.lastUid) || 0,
    lastError: null,
    lastPollAt: 0,
    reconnectAttempts: 0,
  };

  stats.email = Object.assign({ seen: 0, replied: 0, skipped: 0, errors: 0 }, stats.email);

  const mailer = createMailer({ config, logger });

  const threadHits = new Map(); // threadKey -> [timestamps]
  const systemPrompt = buildEmailSystemPrompt(config);
  let client = null;
  let stopping = false;
  let polling = false;
  let reconnectTimer = null;
  let pollTimer = null;
  let debounceTimer = null;

  const tooManyRepliesInThread = (threadKey) => {
    const windowMs = 60 * 60 * 1000;
    const now = Date.now();
    const hits = (threadHits.get(threadKey) ?? []).filter((at) => now - at < windowMs);
    if (hits.length >= config.email.maxRepliesPerThreadPerHour) {
      threadHits.set(threadKey, hits);
      return true;
    }
    hits.push(now);
    threadHits.set(threadKey, hits);
    return false;
  };

  const deliver = (mail) => mailer.send(mail);

  async function answerEmail({ parsed, message, backlog }) {
    const fromAddress = extractAddress(parsed);
    const recipient = resolveReplyRecipient(parsed, config);
    const replyTo = recipient.to;
    if (!recipient.honoredReplyTo && recipient.reason.startsWith('reply-to')) {
      logger.warn(`ignoring differing Reply-To (${recipient.reason}); replying to sender instead`, {
        from: fromAddress,
      });
    }
    const subject = replySubject(parsed.subject);
    const threadKey = `${fromAddress}|${normalizeSubject(parsed.subject)}`;

    const bodyText = stripQuotedHistory(
      parsed.text?.trim() || htmlToText(parsed.html) || '(no readable body)',
    );
    const body = truncate(bodyText, 6_000);
    const history = memory.get(threadKey);

    logger.info(`answering email from ${fromAddress}`, {
      subject: truncate(parsed.subject ?? '(none)', 80),
      uid: message.uid,
      backlog,
      historyTurns: history.length,
    });

    const result = await llm.complete({
      system: systemPrompt,
      history,
      prompt: buildEmailPrompt({ parsed, body, threadKey, backlog }),
      label: `email:${fromAddress}`,
    });

    if (result.skipped) {
      stats.email.skipped += 1;
      return;
    }

    const replyBody = cleanReplyBody(result.text);
    if (!replyBody) {
      logger.warn(`empty reply body for ${fromAddress}; not sending`);
      stats.email.skipped += 1;
      return;
    }

    const references = [...(Array.isArray(parsed.references) ? parsed.references : parsed.references ? [parsed.references] : []), parsed.messageId]
      .filter(Boolean)
      .join(' ');

    if (config.email.autoSend) {
      const info = await deliver({
        to: replyTo,
        subject,
        text: replyBody,
        inReplyTo: parsed.messageId,
        references,
        autoSubmitted: true,
      });
      stats.email.replied += 1;
      store.bump('emailReplied');
      logger.info(`reply sent to ${replyTo}`, { messageId: info.messageId, subject });
    } else if (config.email.reviewTo) {
      const info = await deliver({
        to: config.email.reviewTo,
        subject: `[review] ${subject}`,
        text: `Suggested reply for ${fromAddress}:\n\n${replyBody}`,
        autoSubmitted: false,
      });
      stats.email.replied += 1;
      logger.info(`draft mode: suggested reply emailed to ${config.email.reviewTo}`, {
        messageId: info.messageId,
      });
    } else {
      logger.warn('EMAIL_AUTO_SEND=false but EMAIL_REVIEW_TO is empty; nothing was sent');
      stats.email.skipped += 1;
      return;
    }

    memory.append(
      threadKey,
      'user',
      `From: ${extractName(parsed)} <${fromAddress}>\nSubject: ${parsed.subject ?? '(none)'}\n\n${truncate(bodyText, 1_500)}`,
    );
    memory.append(threadKey, 'assistant', replyBody);
  }

  async function handleFetched(message, { backlog }) {
    let parsed;
    try {
      parsed = await simpleParser(message.source);
    } catch (error) {
      stats.email.errors += 1;
      state.lastError = `parse: ${error.message}`;
      logger.error(`could not parse email uid ${message.uid}: ${error.message}`);
      return;
    }

    stats.email.seen += 1;
    const verdict = classifyEmail(parsed, config);

    if (verdict.skip) {
      stats.email.skipped += 1;
      logger.debug(`skipped email (${verdict.reason})`, { from: verdict.from, uid: message.uid });
      return;
    }

    const threadKey = `${verdict.from}|${normalizeSubject(parsed.subject)}`;
    if (tooManyRepliesInThread(threadKey)) {
      stats.email.skipped += 1;
      logger.warn(`thread rate limit hit for ${verdict.from}; not replying again this hour`);
      return;
    }

    const id = `email:${parsed.messageId ?? `uid-${message.uid}`}`;
    const key = `thread:${threadKey}`;

    queue.push({
      id,
      key,
      source: 'email',
      run: () => answerEmail({ parsed, message, backlog }),
    });
  }

  async function pollOnce(reason, { firstRun = false } = {}) {
    if (stopping || polling || !client || !client.usable) return;
    polling = true;
    try {
      const start = state.lastUid + 1;
      const found = [];
      for await (const message of client.fetch(
        `${start}:*`,
        { uid: true, envelope: true, source: true },
        { uid: true },
      )) {
        if (message.uid <= state.lastUid) continue;
        found.push(message);
        // Move the cursor immediately: a crash must never replay answered mail.
        state.lastUid = Math.max(state.lastUid, message.uid);
        store.setLastUid(state.lastUid);
        if (found.length >= 50) {
          logger.warn('more than 50 new emails in one batch; handling the first 50');
          break;
        }
      }
      state.lastPollAt = Date.now();

      if (!found.length) {
        logger.debug(`mailbox check found nothing new (${reason})`);
        return;
      }

      // A single fresh email is answered immediately. A batch means we were
      // offline: only the newest few are worth answering.
      const backlog = firstRun || found.length > 1;
      const selected = backlog ? found.slice(-Math.max(1, config.email.backlogLimit)) : found;

      if (selected.length < found.length) {
        const dropped = found.length - selected.length;
        stats.email.skipped += dropped;
        logger.warn(`ignoring ${dropped} older messages from the backlog`);
      }

      logger.info(`${found.length} new email(s) picked up (${reason})`);
      for (const message of selected) await handleFetched(message, { backlog });
    } catch (error) {
      stats.email.errors += 1;
      state.lastError = error.message;
      logger.error(`mailbox check failed: ${error.message}`);
    } finally {
      polling = false;
    }
  }

  const schedulePoll = (reason, options) => {
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void pollOnce(reason, options);
    }, 1_500);
    debounceTimer.unref?.();
  };

  function scheduleReconnect() {
    if (stopping || reconnectTimer) return;
    const delay = backoffDelay(state.reconnectAttempts++);
    logger.warn(`reconnecting to Gmail in ${Math.round(delay / 1000)}s`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void boot();
    }, delay);
    reconnectTimer.unref?.();
  }

  async function boot() {
    if (stopping) return;
    try {
      client = new ImapFlow({
        host: config.email.imapHost,
        port: config.email.imapPort,
        secure: config.email.imapPort === 993,
        auth: { user: config.email.user, pass: config.email.appPassword },
        logger: false,
        emitLogs: false,
        clientInfo: { name: 'always-on-ai-agent', version: '1.0.0' },
      });

      client.on('error', (error) => {
        state.lastError = `imap: ${error.message}`;
        logger.warn(`IMAP error: ${error.message}`);
      });
      client.on('close', () => {
        state.connected = false;
        state.idle = false;
        if (!stopping) {
          logger.warn('IMAP connection closed');
          scheduleReconnect();
        }
      });
      client.on('exists', () => schedulePoll('push-notification'));

      await client.connect();
      const mailbox = await client.mailboxOpen('INBOX');
      state.connected = true;
      state.mailbox = 'INBOX';
      state.idle = client.capabilities instanceof Map ? client.capabilities.has('IDLE') : false;
      state.reconnectAttempts = 0;
      state.lastError = null;

      // If the server ever resets UIDs our saved cursor is meaningless.
      const uidValidity = String(mailbox.uidValidity ?? '');
      if (store.data.email.uidValidity && store.data.email.uidValidity !== uidValidity) {
        logger.warn('mailbox UIDVALIDITY changed - resetting the UID cursor');
        state.lastUid = 0;
      }
      store.data.email.uidValidity = uidValidity;
      store.save();

      if (!state.idle) {
        logger.warn('server does not advertise IDLE; falling back to a short poll interval');
      }

      if (!state.lastUid) {
        // First ever run: don't answer the whole mailbox history.
        state.lastUid = Math.max(0, (mailbox.uidNext ?? 1) - 1);
        store.setLastUid(state.lastUid);
        logger.info(
          `first run: baseline UID set to ${state.lastUid} (existing messages are ignored, ${mailbox.exists ?? 0} in the mailbox)`,
        );
        void pollOnce('initial');
      } else {
        logger.info(`resuming after UID ${state.lastUid}`);
        await pollOnce('catch-up', { firstRun: true });
      }

      logger.info('Gmail watcher online', {
        user: config.email.user,
        idle: state.idle,
        autoSend: config.email.autoSend,
      });

      if (pollTimer) clearInterval(pollTimer);
      const seconds = state.idle ? Math.max(60, config.email.pollSeconds) : 60;
      pollTimer = setInterval(() => {
        if (!client?.usable) return;
        void pollOnce('safety-net');
      }, seconds * 1000);
      pollTimer.unref?.();
    } catch (error) {
      state.connected = false;
      state.lastError = `connect: ${error.message}`;
      stats.email.errors += 1;
      logger.error(`IMAP connect failed: ${error.message}`);
      scheduleReconnect();
    }
  }

  mailer
    .verify()
    .then((identity) =>
      logger.info(`outgoing mail ready via ${mailer.mode} as ${identity} (replies send instantly, never as drafts)`),
    )
    .catch((error) =>
      logger.warn(`outgoing mail check failed (${mailer.mode}): ${error.message}`),
    );

  void boot();

  return {
    state,
    pollOnce,
    async stop() {
      stopping = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (pollTimer) clearInterval(pollTimer);
      if (debounceTimer) clearTimeout(debounceTimer);
      queue.stop();
      try {
        await client?.logout();
      } catch {
        /* already gone */
      }
      await mailer.close();
    },
  };
}
