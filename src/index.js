/**
 * Always-on AI agent - entrypoint.
 *
 *   Gmail (IMAP IDLE push)  --\
 *                              >-- local event queue --> AI --> instant reply
 *   Discord (Gateway push)  --/
 *
 * The AI is only invoked when one of those two push sources reports something
 * new. Idle time costs no tokens.
 */
import { config, validateConfig } from './config.js';
import { createLogger, redact } from './logger.js';
import { createTaskQueue } from './bus.js';
import { createStore } from './state.js';
import { Memory } from './memory.js';
import { LLM } from './llm.js';
import { startHealthServer, buildStatus } from './health.js';
import { startEmailWatcher } from './email.js';
import { startDiscordBot } from './discord.js';

const logger = createLogger(config.logLevel);
const stats = {};
const startedAt = Date.now();

const problems = validateConfig(config);
if (problems.length) {
  logger.error(`configuration incomplete - ${problems.length} problem(s) found:`);
  for (const problem of problems) logger.error(`  - ${problem}`);
  logger.error('Fill in .env (see .env.example) and start again.');
  process.exit(1);
}

logger.info('starting always-on AI agent', {
  email: config.email.user,
  ai: `${config.ai.model} @ ${config.ai.baseUrl}`,
  key: redact(config.ai.apiKey),
  autoSend: config.email.autoSend,
  discordToken: redact(config.discord.token),
});

const store = createStore(config.dataDir);
store.load();
logger.info(`state file: ${store.file}`, { lastUid: store.data.email.lastUid });

const memory = new Memory({ maxTurns: config.ai.maxHistory });
const llm = new LLM({ config, logger, stats });
const queue = createTaskQueue({ concurrency: config.queue.concurrency, logger });

let emailWatcher = null;
let discordBot = null;

const health = startHealthServer({
  config,
  logger,
  getStatus: () =>
    buildStatus({
      stats,
      queue,
      llm,
      memory,
      email: emailWatcher?.state,
      discord: discordBot?.state,
      startedAt,
    }),
});

emailWatcher = startEmailWatcher({ config, logger, queue, llm, memory, store, stats });
discordBot = startDiscordBot({ config, logger, queue, llm, memory, stats });

// Keep the free-tier container from sleeping and prune stale memory buckets.
const maintenance = setInterval(() => memory.prune(), 10 * 60 * 1000);
maintenance.unref?.();

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received - shutting down cleanly`);
  health.close();
  await Promise.allSettled([emailWatcher?.stop(), discordBot?.stop()]);
  store.flush();
  logger.info('goodbye');
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  logger.error(`unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
});
process.on('uncaughtException', (error) => {
  logger.error(`uncaught exception: ${error.message}`, error.stack);
});

logger.info('agent is running - waiting for events (idle time uses no AI tokens)');
