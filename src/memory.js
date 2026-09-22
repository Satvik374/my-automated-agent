/**
 * In-memory conversation memory, one bucket per email thread / Discord channel.
 *
 * Keeps the AI cheap: only the last few turns of a given conversation are sent
 * back to the model, never the whole history.
 */
export class Memory {
  constructor({ maxTurns = 12, ttlMs = 6 * 60 * 60 * 1000 } = {}) {
    this.maxTurns = maxTurns;
    this.ttlMs = ttlMs;
    this.buckets = new Map();
  }

  /** Returns the stored messages for a conversation key (oldest first). */
  get(key) {
    const bucket = this.buckets.get(key);
    if (!bucket) return [];
    return bucket.messages.map((m) => ({ ...m }));
  }

  /** Appends a turn and trims the bucket to `maxTurns` turns. */
  append(key, role, content) {
    const text = String(content ?? '').trim();
    if (!key || !text) return;
    const bucket = this.buckets.get(key) ?? { messages: [], touchedAt: Date.now() };
    bucket.messages.push({ role, content: text });
    bucket.touchedAt = Date.now();
    const limit = Math.max(2, this.maxTurns * 2);
    if (bucket.messages.length > limit) bucket.messages.splice(0, bucket.messages.length - limit);
    this.buckets.set(key, bucket);
  }

  reset(key) {
    this.buckets.delete(key);
  }

  prune(now = Date.now()) {
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.touchedAt > this.ttlMs) this.buckets.delete(key);
    }
  }

  get size() {
    return this.buckets.size;
  }
}
