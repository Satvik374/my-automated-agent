/**
 * Crash-safe JSON state, so a restart does not re-answer old messages.
 *
 * On Render's free plan the filesystem is ephemeral: state survives process
 * restarts but not redeploys. Attach a persistent disk and point DATA_DIR at it
 * if you need it to survive deploys.
 */
import fs from 'node:fs';
import path from 'node:path';

export function createStore(dataDir = '.data', { maxHandled = 500 } = {}) {
  const dir = path.resolve(dataDir);
  const file = path.join(dir, 'state.json');

  let data = {
    email: { lastUid: 0, handled: [] },
    counters: {},
    savedAt: null,
  };
  let timer = null;
  let dirty = false;

  const load = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      data = {
        ...data,
        ...raw,
        email: { ...data.email, ...(raw.email ?? {}) },
        counters: { ...data.counters, ...(raw.counters ?? {}) },
      };
    } catch {
      // No state yet (fresh deploy) - that is expected.
    }
    return data;
  };

  const write = () => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      data.savedAt = new Date().toISOString();
      fs.writeFileSync(file, JSON.stringify(data, null, 2));
      dirty = false;
    } catch (error) {
      console.warn(`[state] could not persist ${file}: ${error.message}`);
    }
  };

  const save = (immediate = false) => {
    dirty = true;
    if (immediate) {
      if (timer) clearTimeout(timer);
      timer = null;
      write();
      return;
    }
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      if (dirty) write();
    }, 500);
    timer.unref?.();
  };

  return {
    get data() {
      return data;
    },
    file,
    load,
    save,
    setLastUid(uid) {
      data.email.lastUid = Math.max(data.email.lastUid ?? 0, Number(uid) || 0);
      save();
    },
    hasHandledEmail(id) {
      return Boolean(id) && data.email.handled.includes(id);
    },
    markHandledEmail(id) {
      if (!id) return;
      const handled = data.email.handled;
      if (!handled.includes(id)) handled.push(id);
      if (handled.length > maxHandled) handled.splice(0, handled.length - maxHandled);
      save();
    },
    bump(counter, by = 1) {
      data.counters[counter] = (data.counters[counter] ?? 0) + by;
    },
    flush: () => write(),
  };
}
