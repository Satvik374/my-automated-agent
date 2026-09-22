/**
 * Outgoing mail, with two interchangeable back ends.
 *
 *   smtp      - Gmail app password over SMTP (ports 465/587). Simple, works
 *               locally, on a VPS, or on a paid Render instance.
 *   gmail-api - Gmail REST API over HTTPS (port 443) using OAuth2. Needed on
 *               hosts that block SMTP ports, which includes Render's FREE plan:
 *               "Free web services can't send outbound network traffic on
 *               ports 25, 465, or 587."
 *
 * `MAIL_SEND_MODE=auto` (default) picks gmail-api when OAuth credentials are
 * present, otherwise smtp. Either way the message is transmitted immediately -
 * it is never saved as a draft.
 */
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer';
import { textToHtml } from './util.js';

/** Serialises a mail object into a raw RFC 822 message. */
export async function buildRawMessage(mail) {
  const composer = new MailComposer({
    from: mail.from,
    to: mail.to,
    subject: mail.subject,
    text: mail.text,
    html: mail.html ?? textToHtml(mail.text),
    inReplyTo: mail.inReplyTo || undefined,
    references: mail.references || undefined,
    headers: mail.headers ?? {},
  });
  return new Promise((resolve, reject) => {
    composer.compile().build((error, message) => (error ? reject(error) : resolve(message)));
  });
}

export function resolveSendMode(cfg) {
  const requested = (cfg.mail.sendMode || 'auto').toLowerCase();
  const hasOauth = Boolean(cfg.mail.clientId && cfg.mail.clientSecret && cfg.mail.refreshToken);

  if (requested === 'gmail-api') return 'gmail-api';
  if (requested === 'smtp') return 'smtp';
  return hasOauth ? 'gmail-api' : 'smtp';
}

/**
 * Returns a loud warning when SMTP cannot possibly work in this environment,
 * or null when the configuration looks fine.
 */
export function sendModeWarning(cfg, env = process.env) {
  const mode = resolveSendMode(cfg);
  const onRender = Boolean(env.RENDER || env.RENDER_SERVICE_ID);

  if (mode === 'smtp' && onRender) {
    return (
      'SMTP is selected while running on Render. Render\'s FREE plan blocks outbound ports 25/465/587, ' +
      'so replies will fail to send. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REFRESH_TOKEN ' +
      '(run `node scripts/gmail-oauth.js`), or upgrade to a paid instance.'
    );
  }
  if (!cfg.mail.refreshToken && !cfg.email.appPassword) {
    return 'No way to send mail is configured: set GMAIL_APP_PASSWORD (SMTP) or Google OAuth credentials (Gmail API).';
  }
  return null;
}

function createGmailApiSender({ config, logger }) {
  let cached = { token: null, expiresAt: 0 };

  async function accessToken(force = false) {
    if (!force && cached.token && Date.now() < cached.expiresAt - 60_000) return cached.token;

    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: config.mail.clientId,
        client_secret: config.mail.clientSecret,
        refresh_token: config.mail.refreshToken,
        grant_type: 'refresh_token',
      }),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Google token refresh failed: HTTP ${response.status} ${detail.slice(0, 200)}`);
    }

    const data = await response.json();
    cached = {
      token: data.access_token,
      expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
    };
    return cached.token;
  }

  async function sendOnce(raw, token) {
    const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ raw: raw.toString('base64url') }),
    });
    return response;
  }

  return {
    mode: 'gmail-api',
    async send(mail) {
      const raw = await buildRawMessage(mail);
      let response = await sendOnce(raw, await accessToken());

      if (response.status === 401) {
        // Cached token was revoked or expired early - refresh once and retry.
        response = await sendOnce(raw, await accessToken(true));
      }
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`Gmail API send failed: HTTP ${response.status} ${detail.slice(0, 300)}`);
      }
      const data = await response.json();
      logger?.debug?.('gmail-api accepted the message', { id: data.id, threadId: data.threadId });
      return { messageId: data.id, threadId: data.threadId, response: 'gmail-api' };
    },
    async verify() {
      await accessToken();
      const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
        headers: { authorization: `Bearer ${await accessToken()}` },
      });
      if (!response.ok) throw new Error(`Gmail API profile check failed: HTTP ${response.status}`);
      const profile = await response.json();
      return profile.emailAddress;
    },
    async close() {},
  };
}

function createSmtpSender({ config }) {
  const transporter = nodemailer.createTransport({
    host: config.email.smtpHost,
    port: config.email.smtpPort,
    secure: config.email.smtpPort === 465,
    auth: { user: config.email.user, pass: config.email.appPassword },
    pool: true,
    maxConnections: 2,
  });

  return {
    mode: 'smtp',
    async send(mail) {
      const info = await transporter.sendMail(mail);
      return { messageId: info.messageId, response: info.response };
    },
    async verify() {
      await transporter.verify();
      return config.email.user;
    },
    async close() {
      transporter.close();
    },
  };
}

export function createMailer({ config, logger }) {
  const mode = resolveSendMode(config);
  const sender = mode === 'gmail-api' ? createGmailApiSender({ config, logger }) : createSmtpSender({ config });

  logger?.info(
    sender.mode === 'gmail-api'
      ? 'sending replies over the Gmail API (HTTPS, works on Render free)'
      : `sending replies over SMTP (${config.email.smtpHost}:${config.email.smtpPort})`,
  );

  const warning = sendModeWarning(config);
  if (warning) logger?.warn(warning);

  return {
    get mode() {
      return sender.mode;
    },
    /** Sends immediately. Body text becomes an HTML alternative automatically. */
    send({ to, subject, text, inReplyTo, references, autoSubmitted = true, extraHeaders }) {
      const headers = { ...(extraHeaders ?? {}) };
      if (autoSubmitted && config.email.markAutoSubmitted) {
        headers['Auto-Submitted'] = 'auto-replied';
        headers['X-Auto-Response-Suppress'] = 'All';
      }
      return sender.send({
        from: `"${config.email.fromName.replace(/"/g, '')}" <${config.email.user}>`,
        to,
        subject,
        text,
        html: textToHtml(text),
        inReplyTo,
        references,
        headers,
      });
    },
    verify: () => sender.verify(),
    close: () => sender.close(),
  };
}
