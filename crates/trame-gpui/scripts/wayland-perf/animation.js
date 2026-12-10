(() => {
  const stage = { id: "animation-stage", style: {
    position: "relative", width: 168, height: 80, backgroundColor: "#ffffff",
  } };
  const box = (left, top, width, height, backgroundColor) => ({
    style: { position: "absolute", left, top, width, height, backgroundColor },
  });
  const positions = [[82, 12], [122, 12], [122, 48], [82, 48]];
  const caret = visible => ["setProps", 2, box(20, 20, 5, 28, visible ? "#111111" : "#ffffff")];
  const spinner = phase => ["setProps", 3, box(...positions[phase === null ? 0 : phase],
    18, 18, phase === null ? "#ffffff" : "#1dc549")];
  const flush = (...ops) => nativeFlushOps(JSON.stringify(ops));

  flush(["create", 1, "div"], ["setProps", 1, stage], ["append", 0, 1],
    ["create", 2, "div"], caret(false), ["append", 1, 2],
    ["create", 3, "div"], spinner(null), ["append", 1, 3]);

  function animate() {
    const steps = positions.length * 2;
    let phase = 0;
    let deadline = 0;
    function tick(timestamp) {
      if (timestamp >= deadline) {
        flush(spinner(phase === steps ? null : phase % positions.length));
        if (phase++ === steps) return;
        deadline = timestamp + 200;
      }
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }

  let started = false;
  globalThis.dispatchEvent = (_, name) => {
    if (name !== "hostTheme" || started) return;
    started = true;
    // Let the first rendered frame park before starting either repeating update.
    setTimeout(() => {
      let phase = 0;
      const interval = setInterval(() => {
        flush(caret(phase++ % 2 === 0));
        if (phase !== 4) return;
        clearInterval(interval);
        setTimeout(animate, 250);
      }, 250);
    }, 3500);
  };
  globalThis.__trameIoEvent = () => {};
})();
