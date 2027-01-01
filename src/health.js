/**
 * Health endpoint.
 *
 * Render (and any uptime monitor) needs an open port. Hitting this URL every
 * few minutes is also what keeps a free Render web service from sleeping, so the
 * agent stays online 24/7.
 *
 * The detailed status (Discord tag, mailbox, AI model, token use, queue and
 * last errors) is operator information, so it is not public: remote callers
 * get a minimal `{ status }` body, and the full JSON needs either a valid
 * STATUS_TOKEN header or - when no token is configured - a loopback socket.
 * The status code is unaffected either way, so Render health checks and
 * uptime pingers keep working without credentials.
 */
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { compactNumber } from './util.js';

/** The only fields an unauthenticated remote caller may see. */
export function publicStatus(status) {
  return { status: status?.status === 'ok' ? 'ok' : 'degraded' };
}

export function isLoopbackAddress(address) {
  if (!address) return false;
  const addr = String(address).toLowerCase();
  return addr === '::1' || addr.startsWith('127.') || addr.startsWith('::ffff:127.');
}

const digest = (value) => createHash('sha256').update(String(value)).digest();

/**
 * Timing-safe STATUS_TOKEN check. Accepts `Authorization: Bearer <token>` or
 * `X-Status-Token: <token>`; a token in the URL query string is deliberately
 * NOT accepted, because URLs end up in proxy and monitor logs.
 */
export function hasValidStatusToken(req, token) {
  if (!token) return false;
  const auth = req?.headers?.authorization;
  const bearer = typeof auth === 'string' && /^Bearer\s+(.+)$/i.exec(auth.trim())?.[1]?.trim();
  const presented = bearer || req?.headers?.['x-status-token'];
  if (!presented || typeof presented !== 'string') return false;
  // Compare digests so timingSafeEqual never throws on length mismatch and
  // the comparison leaks neither the token nor its length.
  return timingSafeEqual(digest(presented), digest(token));
}

/**
 * Who may see the detailed status: a valid token, or - only when no token is
 * configured - a request that arrived on a loopback socket (local curl).
 * Forwarded-for headers are never trusted: they are caller-controlled, and
 * behind a same-host reverse proxy every remote caller would look loopback,
 * which is exactly when STATUS_TOKEN must be set.
 */
export function canViewDetailedStatus(req, config) {
  const token = config?.health?.statusToken;
  if (token) return hasValidStatusToken(req, token);
  return isLoopbackAddress(req?.socket?.remoteAddress);
}

export function startHealthServer({ config, logger, getStatus }) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const headOnly = req.method === 'HEAD';
    const send = (code, headers, body) => {
      res.writeHead(code, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
      res.end(headOnly ? undefined : body);
    };

    if (req.method !== 'GET' && !headOnly) {
      send(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' }, 'Method not allowed\n');
      return;
    }

    if (url.pathname === '/') {
      send(
        200,
        { 'content-type': 'text/plain; charset=utf-8' },
        'Always-on AI agent is running.\n\n' +
          `Health: ${config.health.path} (minimal status; detailed JSON needs STATUS_TOKEN)\n` +
          'Endpoints: GET /healthz, GET /status\n',
      );
      return;
    }

    if (url.pathname === config.health.path || url.pathname === '/status') {
      const status = getStatus();
      const detailed = canViewDetailedStatus(req, config);
      const body = JSON.stringify(detailed ? status : publicStatus(status), null, 2);

      // {health.path} answers 200 whenever the process is alive, so a bad
      // credential never makes Render roll back a deploy or restart the
      // service while it backs off and retries. `/status` is the strict one:
      // 503 while Gmail or Discord is not connected, for uptime monitors.
      // Both codes apply to the minimal public body too.
      const strict = url.pathname === '/status';
      const code = strict && status.status !== 'ok' ? 503 : 200;

      send(code, { 'content-type': 'application/json; charset=utf-8' }, body);
      return;
    }

    send(404, { 'content-type': 'text/plain; charset=utf-8' }, 'Not found\n');
  });

  server.on('error', (error) => {
    logger.error(`health server error: ${error.message}`);
  });

  server.listen(config.health.port, config.health.host, () => {
    logger.info(`health server listening on http://${config.health.host}:${config.health.port}${config.health.path}`);
  });

  return server;
}

/** Serialises the live state into the JSON the health endpoint returns. */
export function buildStatus({ stats, queue, llm, memory, email, discord, startedAt }) {
  const healthy = Boolean(discord?.ready || email?.connected);
  return {
    status: healthy ? 'ok' : 'degraded',
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    uptime: `${Math.floor((Date.now() - startedAt) / 3600000)}h ${Math.floor(((Date.now() - startedAt) % 3600000) / 60000)}m`,
    now: new Date().toISOString(),
    discord: {
      ready: Boolean(discord?.ready),
      tag: discord?.tag ?? null,
      pingMs: discord?.ping ?? null,
      messagesSeen: stats.discord?.messages ?? 0,
      repliesSent: stats.discord?.replies ?? 0,
      errors: stats.discord?.errors ?? 0,
      lastError: discord?.lastError ?? null,
    },
    imap: {
      connected: Boolean(email?.connected),
      idle: Boolean(email?.idle),
      mailbox: email?.mailbox ?? null,
      lastUid: email?.lastUid ?? 0,
      emailsSeen: stats.email?.seen ?? 0,
      repliesSent: stats.email?.replies ?? 0,
      skipped: stats.email?.skipped ?? 0,
      errors: stats.email?.errors ?? 0,
      lastError: email?.lastError ?? null,
    },
    ai: {
      model: llm.config.ai.model,
      calls: llm.stats.calls,
      failures: llm.stats.failures,
      tokensIn: llm.stats.tokensIn,
      tokensOut: llm.stats.tokensOut,
      tokensToday: llm.tokensToday,
      dailyBudget: llm.budget,
      budgetSkips: llm.stats.budgetSkips,
      tokensTotal: compactNumber(llm.stats.tokensIn + llm.stats.tokensOut),
    },
    queue: { ...queue.stats, depth: queue.depth },
    memoryBuckets: memory.size,
  };
}
