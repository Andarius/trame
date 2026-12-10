window.trame = Object.freeze({
  postMessage(value) {
    const json = JSON.stringify(value);
    if (typeof json === "string" && json.length <= 65536) webkit.messageHandlers.message.postMessage(json);
  },
});

window.trameReady = () => {
  const handlers = webkit.messageHandlers;
  let dirty = false;
  let lastHeight = 0;
  const update = () => {
    if (dirty) return;
    dirty = true;
    // Offscreen views can throttle animation frames.
    setTimeout(() => {
      dirty = false;
      const height = Math.ceil(Math.max(document.body.getBoundingClientRect().height, document.body.scrollHeight));
      if (height !== lastHeight) handlers.height.postMessage(lastHeight = height);
      handlers.dirty.postMessage(true);
    }, 0);
  };
  new ResizeObserver(update).observe(document.body);
  new MutationObserver(update).observe(document.body, {attributes:true, characterData:true, childList:true, subtree:true});
  document.addEventListener("input", update);
  document.addEventListener("change", update);
  document.addEventListener("load", update, true);
  document.fonts.ready.then(update);
  update();
};
