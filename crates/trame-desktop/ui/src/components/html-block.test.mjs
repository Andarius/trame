import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { HTML_BLOCK_MAX_BYTES, HTML_DATA_MAX_BYTES, htmlBlockDocument, htmlDataReceiver, htmlSourceError } from "./html-block.ts";

function mount(markup, receive) {
  const script = markup.match(/<script>([\s\S]+?)<\/script>/)[1];
  let load;
  const events = [];
  const packets = [];
  const window = {
    trame: Object.freeze({ postMessage: value => {
      const packet = JSON.stringify(value);
      packets.push(packet);
      receive(JSON.parse(packet));
    } }),
    addEventListener: (type, handler) => { if (type === "load") load = handler; },
    dispatchEvent: event => events.push(event.type),
  };
  runInNewContext(script, { window, TextEncoder, Event, setTimeout: callback => callback() });
  load();
  return { window, events, packets };
}

test("HTML source limits use UTF-8 bytes", () => {
  const source = "é".repeat(HTML_BLOCK_MAX_BYTES / 2);
  assert.equal(htmlSourceError(source), undefined);
  assert.match(htmlSourceError(source + "!"), /512 KB/);
});

test("persisted HTML data is restored as plain JSON without breaking script or changing user source", () => {
  const stored = JSON.parse('{"__proto__":{"name":"data"},"count":2,"text":"</ScRiPt>\u2028\u2029"}');
  const source = "<script>/* user HTML */</script><p>Original</p>";
  const markup = htmlBlockDocument(source, stored);
  assert.ok(markup.endsWith(source));
  assert.ok(!markup.includes("</ScRiPt>"));
  const { events, window } = mount(markup, () => {});
  assert.deepEqual(events, ["trame:init"]);
  assert.equal(JSON.stringify(window.trame.data), JSON.stringify(stored));
  assert.ok(Object.hasOwn(window.trame.data, "__proto__"));
});

test("window.trame.send accepts the full byte budget and respects the native packet limit", () => {
  const stored = [];
  const receive = htmlDataReceiver(data => stored.push(data));
  const { window, packets } = mount(htmlBlockDocument("<p>Test</p>", undefined), receive);
  const boundary = "é".repeat((HTML_DATA_MAX_BYTES - 2) / 2);
  window.trame.send(boundary);
  assert.deepEqual(stored, [boundary]);
  assert.ok(packets.length > 1);
  assert.ok(packets.every(packet => Buffer.byteLength(JSON.stringify(packet)) <= 64 * 1024));
  window.trame.send(boundary + "!");
  window.trame.send(undefined);
  const cyclic = {};
  cyclic.self = cyclic;
  window.trame.send(cyclic);
  assert.deepEqual(stored, [boundary]);
  window.trame.send({ count: 4 });
  assert.deepEqual(stored, [boundary, { count: 4 }]);
});

test("malformed and oversized packets cannot reach the page writer", () => {
  const stored = [];
  const receive = htmlDataReceiver(data => stored.push(data));
  receive({ trame: "html-data", i: 1, count: 2, text: "{}" });
  receive({ trame: "html-data", i: 0, count: 1, text: "{" });
  for (let i = 0; i < 8; i++) receive({ trame: "html-data", i, count: 8, text: "é".repeat(8192) });
  assert.deepEqual(stored, []);
  receive({ trame: "html-data", i: 0, count: 1, text: "null" });
  assert.deepEqual(stored, [null]);
});
