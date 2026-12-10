(() => {
  const jobs = new Map();
  let sequence = 0;
  const now = hostNow;
  globalThis.performance = { now };
  const inspect = value => {
    if (typeof value !== "object" || value === null) return String(value);
    if (value.stack) return String(value.stack);
    try { return JSON.stringify(value); } catch { return String(value); }
  };
  globalThis.console = {};
  for (const level of ["debug", "log", "info", "warn", "error", "trace"]) {
    console[level] = (...args) => hostLog(level + ": " + args.map(inspect).join(" "));
  }
  if (typeof globalThis.queueMicrotask !== "function") {
    globalThis.queueMicrotask = callback => Promise.resolve().then(callback);
  }
  function schedule(callback, delay, args, repeat) {
    if (typeof callback !== "function") throw new TypeError("Expected timer callback");
    const ms = Math.max(repeat ? 1 : 0, Math.min(Number(delay) || 0, 2147483647));
    const id = ++sequence;
    jobs.set(id, { run: () => callback(...args), deadline: now() + ms, period: repeat ? ms : null });
    return id;
  }
  globalThis.setTimeout = (fn, ms, ...args) => schedule(fn, ms, args, false);
  globalThis.setInterval = (fn, ms, ...args) => schedule(fn, ms, args, true);
  globalThis.clearImmediate = globalThis.clearInterval = globalThis.clearTimeout = id => jobs.delete(id);
  globalThis.setImmediate = (fn, ...args) => setTimeout(fn, 0, ...args);
  globalThis.requestAnimationFrame = fn => setTimeout(() => fn(now()), 1000 / 60);
  globalThis.cancelAnimationFrame = clearTimeout;

  function first() {
    let next;
    for (const entry of jobs) {
      if (!next || entry[1].deadline < next[1].deadline) next = entry;
    }
    return next;
  }
  globalThis.hostNextDelay = () => {
    const next = first();
    return next ? Math.max(0, next[1].deadline - now()) : -1;
  };
  globalThis.hostFireTimer = () => {
    const next = first();
    if (!next || next[1].deadline > now()) return;
    const [id, job] = next;
    if (job.period === null) jobs.delete(id);
    else job.deadline = now() + job.period;
    job.run();
  };
})();
