/**
 * The local trigger router - the piece that keeps token usage near zero.
 *
 * Nothing in this file talks to an AI. Gmail and Discord push events into it
 * (IMAP IDLE / Discord Gateway websocket), and only then is a task created. If
 * no message arrives, no AI call happens, ever.
 *
 * Guarantees it provides:
 *   - de-duplication: the same email UID / Discord message ID is handled once
 *   - per-key ordering: two messages in one thread/channel are answered in order
 *   - global concurrency limit: a burst of messages cannot spawn 100 AI calls
 *   - failures are logged, never thrown into the socket handler
 */
export function createTaskQueue({ concurrency = 2, dedupeTtlMs = 30 * 60 * 1000, logger }) {
  const tails = new Map();
  const seen = new Map();

  const stats = { accepted: 0, completed: 0, failed: 0, duplicates: 0, running: 0, waiting: 0 };

  let active = 0;
  const waiters = [];

  const acquire = async () => {
    if (active < concurrency) {
      active += 1;
      return;
    }
    stats.waiting += 1;
    await new Promise((resolve) => waiters.push(resolve));
    stats.waiting -= 1;
  };

  const release = () => {
    const next = waiters.shift();
    if (next) next(); // hand the slot straight over, `active` stays the same
    else active -= 1;
  };

  const execute = async (task) => {
    await acquire();
    stats.running += 1;
    const startedAt = Date.now();
    try {
      await task.run();
      stats.completed += 1;
      logger?.debug?.(`task done in ${Date.now() - startedAt}ms`, { source: task.source, key: task.key });
    } catch (error) {
      stats.failed += 1;
      logger?.error?.(`task failed: ${error?.message ?? error}`, { source: task.source, key: task.key });
    } finally {
      stats.running -= 1;
      release();
    }
  };

  const cleanup = setInterval(() => {
    const cutoff = Date.now() - dedupeTtlMs;
    for (const [id, at] of seen) if (at < cutoff) seen.delete(id);
  }, Math.min(dedupeTtlMs, 5 * 60 * 1000));
  cleanup.unref?.();

  /**
   * Enqueues an event. Returns a promise that settles when the task finished
   * (handy for tests) or resolves immediately for duplicates.
   */
  const push = ({ id, key = 'default', source = 'unknown', run }) => {
    if (id) {
      if (seen.has(id)) {
        stats.duplicates += 1;
        logger?.debug?.(`duplicate event ignored`, { source, id });
        return Promise.resolve({ duplicate: true });
      }
      seen.set(id, Date.now());
    }

    stats.accepted += 1;
    const previous = tails.get(key) ?? Promise.resolve();
    const chained = previous.then(() => execute({ run, key, source }));

    // Keep the chain alive even if this task failed (errors already swallowed).
    const tracked = chained.then(
      () => ({ ok: true }),
      () => ({ ok: false }),
    );
    tails.set(key, tracked);
    tracked.finally(() => {
      if (tails.get(key) === tracked) tails.delete(key);
    });

    return tracked;
  };

  return {
    push,
    stats,
    get depth() {
      return stats.waiting + stats.running;
    },
    stop() {
      clearInterval(cleanup);
    },
  };
}
