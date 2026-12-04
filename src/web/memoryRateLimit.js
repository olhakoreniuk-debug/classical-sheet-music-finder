// In-memory fixed-window rate limit (per client address). Used for Georgio's
// chat, which spends free-tier language-model quota but writes nothing, so it
// needs no database. Bounded: at most `maxKeys` clients are tracked.

export function createMemoryRateLimit({ limit, windowMs, maxKeys = 10_000, now = Date.now }) {
  const windows = new Map();
  return {
    /** Counts one request; returns null if allowed, else the seconds until the window resets. */
    hit(key) {
      const t = now();
      let w = windows.get(key);
      if (!w || t - w.start >= windowMs) {
        windows.delete(key);
        w = { start: t, count: 0 };
        windows.set(key, w);
        if (windows.size > maxKeys) windows.delete(windows.keys().next().value);
      }
      w.count += 1;
      return w.count > limit ? Math.max(1, Math.ceil((w.start + windowMs - t) / 1000)) : null;
    },
  };
}
