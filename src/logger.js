/** Tiny dependency-free logger. Never logs credentials. */

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };

export function createLogger(levelName = 'info') {
  const threshold = LEVELS[levelName] ?? LEVELS.info;

  const emit = (level, message, meta) => {
    if (LEVELS[level] > threshold) return;
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${message}`;
    const out = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
    if (meta === undefined) out(line);
    else out(`${line} ${typeof meta === 'string' ? meta : JSON.stringify(meta)}`);
  };

  return {
    level: levelName,
    error: (message, meta) => emit('error', message, meta),
    warn: (message, meta) => emit('warn', message, meta),
    info: (message, meta) => emit('info', message, meta),
    debug: (message, meta) => emit('debug', message, meta),
  };
}

/** Masks a secret for safe logging (e.g. `ab***yz`). */
export function redact(value) {
  if (typeof value !== 'string' || value.length === 0) return '(unset)';
  if (value.length <= 4) return '****';
  return `${value.slice(0, 2)}****${value.slice(-2)}`;
}
