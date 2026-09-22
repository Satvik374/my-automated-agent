/** Small shared helpers. */

/** Splits text into chunks no longer than `size` (Discord's 2000 char limit). */
export function chunk(text, size) {
  const value = String(text ?? '');
  if (value.length <= size) return [value];
  const parts = [];
  let rest = value;
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size);
    if (cut < size * 0.5) cut = rest.lastIndexOf(' ', size);
    if (cut < size * 0.5) cut = size;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length) parts.push(rest);
  return parts;
}

/**
 * `Re: Fwd: [3] Hello` -> `hello`, so every reply in a thread lands in the same
 * memory bucket (and therefore the same AI conversation).
 */
export function normalizeSubject(subject) {
  let value = String(subject ?? '');
  let previous;
  do {
    previous = value;
    value = value
      .replace(/^(\s*(re|fw|fwd|aw|sv|vs)\s*(\[\d+\])?\s*:\s*)+/i, ' ')
      .replace(/^\s*\[\d+\]\s*/, ' ');
  } while (value !== previous);
  return value.replace(/\s+/g, ' ').trim().toLowerCase();
}

export function escapeHtml(text) {
  return String(text ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );
}

/** Turns a plain-text body into simple, readable HTML. */
export function textToHtml(text) {
  return String(text ?? '')
    .split(/\n{2,}/)
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
}

/** Rough HTML -> text conversion, used when a mail has no text/plain part. */
export function htmlToText(html) {
  return String(html ?? '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function truncate(text, max) {
  const value = String(text ?? '');
  return value.length <= max ? value : `${value.slice(0, max)}\n[...truncated]`;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Exponential backoff with jitter, used by the reconnect loops. */
export function backoffDelay(attempt, baseMs = 1_000, maxMs = 60_000, jitter = 0.2) {
  const raw = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 10));
  const spread = raw * jitter;
  return Math.round(Math.min(maxMs, raw - spread + Math.random() * spread * 2));
}

/** e.g. `1.2k`, `34k`, for compact status output. */
export function compactNumber(value) {
  const n = Number(value ?? 0);
  if (n < 1_000) return String(n);
  if (n < 1_000_000) return `${(n / 1_000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}
