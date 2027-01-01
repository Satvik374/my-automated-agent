/**
 * Configuration loader.
 *
 * Everything is read from environment variables (see .env.example). Loading is
 * split into a pure `loadConfig(env)` function so tests can build configs
 * without touching the real process environment.
 */
import dotenv from 'dotenv';

dotenv.config({ quiet: true });

const bool = (value, fallback) => {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'y', 'on'].includes(String(value).trim().toLowerCase());
};

const int = (value, fallback) => {
  if (value === undefined || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const num = (value, fallback) => {
  if (value === undefined || value === '') return fallback;
  const parsed = Number.parseFloat(String(value));
  return Number.isFinite(parsed) ? parsed : fallback;
};

const list = (value) =>
  String(value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

const str = (value, fallback = '') => (value === undefined ? fallback : String(value).trim());

export function loadConfig(env = process.env) {
  return {
    logLevel: str(env.LOG_LEVEL, 'info'),
    dataDir: str(env.DATA_DIR, '.data'),

    health: {
      port: int(env.PORT, 3000),
      host: str(env.HOST, '0.0.0.0'),
      path: '/healthz',
      // Detailed status (bot tag, mailbox, model, token use, last errors) is
      // operator-only. Set a long random STATUS_TOKEN and send it as
      // `Authorization: Bearer <token>` (or X-Status-Token) to see it over
      // the network; without one, detail is loopback-only and everyone else
      // gets a minimal { status } body. Never put the token in a URL query
      // string - it would land in proxy/monitor logs, so it is not accepted.
      statusToken: str(env.STATUS_TOKEN),
    },

    email: {
      user: str(env.GMAIL_USER),
      appPassword: str(env.GMAIL_APP_PASSWORD).replace(/\s+/g, ''),
      fromName: str(env.EMAIL_FROM_NAME, 'AI Assistant'),

      imapHost: str(env.IMAP_HOST, 'imap.gmail.com'),
      imapPort: int(env.IMAP_PORT, 993),
      smtpHost: str(env.SMTP_HOST, 'smtp.gmail.com'),
      smtpPort: int(env.SMTP_PORT, 465),

      autoSend: bool(env.EMAIL_AUTO_SEND, true),
      reviewTo: str(env.EMAIL_REVIEW_TO),
      // A sender-supplied Reply-To is untrusted: honouring one that differs
      // from From lets anyone aim AI replies at a third party. Opt in only
      // if your correspondents legitimately use a different reply address.
      honorReplyTo: bool(env.EMAIL_HONOR_REPLY_TO, false),

      allowedSenders: list(env.EMAIL_ALLOWED_SENDERS).map((e) => e.toLowerCase()),
      ignoredSenders: list(env.EMAIL_IGNORED_SENDERS).map((e) => e.toLowerCase()),

      ignoreBulk: bool(env.EMAIL_IGNORE_BULK, true),
      ignoreAutoSubmitted: bool(env.EMAIL_IGNORE_AUTO_SUBMITTED, true),

      maxRepliesPerThreadPerHour: int(env.EMAIL_MAX_REPLIES_PER_THREAD_PER_HOUR, 4),
      maxAgeMinutes: int(env.EMAIL_MAX_AGE_MINUTES, 120),
      backlogLimit: int(env.EMAIL_BACKLOG_LIMIT, 5),
      markAutoSubmitted: bool(env.EMAIL_MARK_AUTO_SUBMITTED, true),
      pollSeconds: int(env.EMAIL_POLL_SECONDS, 300),
    },

    mail: {
      // auto | smtp | gmail-api  (auto prefers gmail-api when OAuth creds exist)
      sendMode: str(env.MAIL_SEND_MODE, 'auto').toLowerCase(),
      clientId: str(env.GOOGLE_CLIENT_ID),
      clientSecret: str(env.GOOGLE_CLIENT_SECRET),
      refreshToken: str(env.GOOGLE_REFRESH_TOKEN),
    },

    discord: {
      token: str(env.DISCORD_TOKEN),
      replyToDms: bool(env.DISCORD_REPLY_TO_DMS, true),
      requireMention: bool(env.DISCORD_REQUIRE_MENTION, true),
      allowedChannelIds: list(env.DISCORD_ALLOWED_CHANNEL_IDS),
      ignoredChannelIds: list(env.DISCORD_IGNORED_CHANNEL_IDS),
      maxRepliesPerChannelPerMinute: int(env.DISCORD_MAX_REPLIES_PER_CHANNEL_PER_MINUTE, 5),
      maxChars: 1900,
    },

    ai: {
      apiKey: str(env.AI_API_KEY),
      baseUrl: str(env.AI_BASE_URL, 'https://api.openai.com/v1').replace(/\/+$/, ''),
      model: str(env.AI_MODEL, 'gpt-4.1-mini'),
      extraInstructions: str(env.AI_EXTRA_INSTRUCTIONS),
      maxTokens: int(env.AI_MAX_TOKENS, 700),
      temperature: num(env.AI_TEMPERATURE, 0.4),
      maxHistory: int(env.AI_MAX_HISTORY, 12),
      dailyTokenBudget: int(env.AI_DAILY_TOKEN_BUDGET, 0),
      timeoutMs: int(env.AI_TIMEOUT_MS, 60_000),
    },

    queue: {
      concurrency: Math.max(1, int(env.QUEUE_CONCURRENCY, 2)),
    },
  };
}

export const config = loadConfig();

/** Returns a list of human readable problems with the config. */
export function validateConfig(cfg = config) {
  const problems = [];

  if (!cfg.email.user) problems.push('GMAIL_USER is missing (your full Gmail address).');
  if (!cfg.email.appPassword) {
    problems.push('GMAIL_APP_PASSWORD is missing (16-character Google App Password).');
  } else if (cfg.email.appPassword.length !== 16) {
    problems.push(
      `GMAIL_APP_PASSWORD looks wrong: expected 16 characters, got ${cfg.email.appPassword.length}. Use a Google App Password, not your account password.`,
    );
  }
  if (cfg.email.user && !cfg.email.user.includes('@')) {
    problems.push(`GMAIL_USER="${cfg.email.user}" does not look like an email address.`);
  }

  if (!cfg.discord.token) problems.push('DISCORD_TOKEN is missing.');

  const sendMode = (cfg.mail.sendMode || 'auto').toLowerCase();
  const hasOauth = Boolean(cfg.mail.clientId && cfg.mail.clientSecret && cfg.mail.refreshToken);
  if (['smtp', 'gmail-api'].includes(sendMode) === false && sendMode !== 'auto') {
    problems.push(`MAIL_SEND_MODE="${cfg.mail.sendMode}" is invalid; use auto, smtp or gmail-api.`);
  }
  // `auto` needs either an app password (also required for IMAP) or OAuth creds;
  // the missing-password case above already covers the worst case.
  if (sendMode === 'gmail-api' && !hasOauth) {
    problems.push(
      'MAIL_SEND_MODE=gmail-api needs GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REFRESH_TOKEN (run `node scripts/gmail-oauth.js`).',
    );
  }


  const localAi = /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0)/.test(cfg.ai.baseUrl);
  if (!cfg.ai.apiKey && !localAi) {
    problems.push(
      'AI_API_KEY is missing. Set a key for your provider, or point AI_BASE_URL at a local model (e.g. http://127.0.0.1:11434/v1 for Ollama).',
    );
  }
  if (!cfg.ai.model) problems.push('AI_MODEL is missing.');

  if (cfg.health?.statusToken && cfg.health.statusToken.length < 16) {
    problems.push(
      'STATUS_TOKEN is too short: use at least 16 characters (a long random value), or leave it unset for loopback-only detailed status.',
    );
  }

  return problems;
}
