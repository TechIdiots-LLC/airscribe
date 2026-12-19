/**
 * A warning when the server stops answering: a timer that fires late means something held the event loop, and nothing
 * else was answered meanwhile (docs/database.md#slow-queries).
 * @param {object} [o] - Options.
 * @param {number} [o.everyMs] - How often to look.
 * @param {number} [o.stalledMs] - How late counts as a stall.
 * @param {(line: string) => void} [o.log] - Where the warning goes.
 * @param {() => number} [o.now] - The clock, in milliseconds.
 * @returns {() => void} Stop watching.
 */
export function watchStalls({ everyMs = 1000, stalledMs = 1000, log = (line) => console.warn(line),
  now = () => performance.now() } = {}) {
  let last = now();
  const timer = setInterval(() => {
    const t = now();
    const late = t - last - everyMs;
    last = t;
    if (late >= stalledMs) log(`[server] stalled for ${(late / 1000).toFixed(1)} s: nothing was answered meanwhile`);
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
