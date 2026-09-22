/**
 * Health endpoint.
 *
 * Render (and any uptime monitor) needs an open port. Hitting this URL every
 * few minutes is also what keeps a free Render web service from sleeping, so the
 * agent stays online 24/7.
 */
import http from 'node:http';
import { compactNumber } from './util.js';

export function startHealthServer({ config, logger, getStatus }) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

    if (url.pathname === '/' ) {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(
        'Always-on AI agent is running.\n\n' +
          `Health: ${config.health.path}\n` +
          'Endpoints: GET /healthz (JSON status)\n',
      );
      return;
    }

    if (url.pathname === config.health.path || url.pathname === '/status') {
      const status = getStatus();
      const body = JSON.stringify(status, null, 2);

      // {health.path} answers 200 whenever the process is alive, so a bad
      // credential never makes Render roll back a deploy or restart the
      // service while it backs off and retries. `/status` is the strict one:
      // 503 while Gmail or Discord is not connected, for uptime monitors.
      const strict = url.pathname === '/status';
      const code = strict && status.status !== 'ok' ? 503 : 200;

      res.writeHead(code, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(body);
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found\n');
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
