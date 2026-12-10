(() => {
  const schedule = globalThis.setTimeout;
  const fetch = globalThis.fetch;
  const fixtureTitle = /^(Wake probe visible|Restored workspace)$/;
  const trace = (event, id, fields) => hostLog(`wake_probe=${JSON.stringify({ event, id, ms: hostNow(), ...fields })}`);
  let nextId = 0;
  let pollingTimer = false;

  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay !== 5000 || typeof callback !== "function") return schedule(callback, delay, ...args);
    return schedule((...values) => {
      pollingTimer = true;
      try { return callback(...values); } finally { pollingTimer = false; }
    }, delay, ...args);
  };

  globalThis.fetch = (input, init) => {
    if (input !== "/api/board" || !init?.headers?.["if-none-match"]) return fetch(input, init);
    const id = ++nextId;
    trace("request", id, { source: pollingTimer ? "workspace timer" : "workspace refresh" });
    return fetch(input, init).then(response => {
      trace("response", id, { status: response.status });
      if (response.status !== 200) return response;
      const read = response.json.bind(response);
      response.json = () => read().then(data => {
        const title = data.sessions?.find(card => fixtureTitle.test(card.title))?.title ?? null;
        trace("board", id, { title });
        return data;
      });
      return response;
    });
  };
  trace("ready", 0, {});
})();
