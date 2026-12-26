import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

const host = readFileSync(new URL("data-host.js", import.meta.url), "utf8");
const urlFields = ["href", "origin", "protocol", "username", "password", "host", "hostname", "port", "pathname", "search", "hash"];

function createHost(globals = {}) {
  const commands = [];
  const context = createContext({
    ...globals,
    assert,
    console: { error: error => { throw error; } },
    Intl: undefined,
    __trameBaseURL: "http://127.0.0.1:4810/",
    __trameIo: (command, body) => commands.push({ ...JSON.parse(command), ...(body && { body: [...body] }) }),
    __trameParseURL: command => {
      const { input, base, set } = JSON.parse(command);
      try {
        const url = new URL(input, base);
        if (set) url[set[0]] = set[1];
        return JSON.stringify(Object.fromEntries(urlFields.map(key => [key, url[key]])));
      } catch {
        return null;
      }
    },
  });
  runInContext(host, context);
  return {
    commands,
    run: code => runInContext(code, context),
    emit: (command, event) => context.__trameIoEvent(JSON.stringify({ id: command.id, ...event })),
  };
}

test("fetch preserves HTTP status, multivalue headers, text and byte bodies and abort reasons", async () => {
  const { commands, run, emit } = createHost();
  const result = run(`(async () => {
    const response = await fetch('/api/echo', {
      method: 'post', headers: [['X-Key', ' first '], ['x-key', 'second']],
      body: Uint8Array.of(8, 0, 255, 9).subarray(1, 3),
    });
    assert.equal(response.status, 404);
    assert.equal(response.ok, false);
    assert.equal(response.headers.get('ETAG'), 'v1');
    const clone = response.clone();
    assert.equal((await response.json()).message, 'été 🚲');
    assert.equal(new TextDecoder().decode(await clone.clone().arrayBuffer()), '{"message":"été 🚲"}');
    assert.equal(await clone.text(), '{"message":"été 🚲"}');
    await assert.rejects(response.text(), { name: 'TypeError' });
    const binary = await fetch('/api/raw');
    assert.deepEqual([...await binary.clone().bytes()], [255, 104, 105]);
    assert.equal(await binary.text(), '\uFFFDhi');
  })()`);
  assert.deepEqual(commands[0], {
    op: "fetch", id: 1, method: "POST", url: "http://127.0.0.1:4810/api/echo",
    headers: [["x-key", "first, second"]], body: [0, 255],
  });
  emit(commands[0], {
    type: "fetchResponse", status: 404, statusText: "Not Found", url: commands[0].url,
    headers: [["ETag", "v1"]], text: '{"message":"été 🚲"}',
  });
  await new Promise(setImmediate);
  emit(commands[1], { type: "fetchResponse", status: 200, statusText: "OK", url: commands[1].url, headers: [], bytes: [255, 104, 105] });
  await result;

  const canceled = run(`(async () => {
    const controller = new AbortController();
    const response = fetch('/api/board', { signal: controller.signal });
    controller.signal.dispatchEvent(new Event('abort'));
    controller.signal.onabort = event => event.stopImmediatePropagation();
    controller.abort('superseded');
    await assert.rejects(response, reason => reason === 'superseded');
    await assert.rejects(fetch('/api/board', { signal: controller.signal }), reason => reason === 'superseded');
  })()`);
  assert.deepEqual(commands.slice(2).map(command => command.op), ["fetch", "abortFetch"]);
  emit(commands[2], { type: "fetchError", message: "late failure" });
  await canceled;
});

test("WebSocket and EventSource deliver messages and report close and reconnect states", () => {
  const { commands, run, emit } = createHost();
  run(`
    const socket = new WebSocket('/socket', ['trame']);
    assert.equal(socket.readyState, WebSocket.CONNECTING);
    assert.throws(() => socket.send('too early'), { name: 'InvalidStateError' });
    socket.binaryType = 'arraybuffer';
    let messages = 0;
    socket.onopen = () => {
      assert.equal(socket.protocol, 'trame');
      socket.send('hello');
      socket.send(Uint8Array.of(7, 8, 9).subarray(1));
    };
    socket.onmessage = event => {
      if (messages++ === 0) assert.equal(event.data, 'world');
      else assert.equal(new Uint8Array(event.data).join(','), '4,5');
    };
    let close;
    socket.onclose = event => { close = event; };
  `);
  assert.equal(commands[0].url, "ws://127.0.0.1:4810/socket");
  emit(commands[0], { type: "wsOpen", protocol: "trame" });
  emit(commands[0], { type: "wsMessage", text: "world" });
  emit(commands[0], { type: "wsMessage", bytes: [4, 5] });
  assert.equal(commands[1].text, "hello");
  assert.deepEqual(commands[2].bytes, [8, 9]);
  run("assert.equal(messages, 2); socket.close(4001, 'done'); assert.equal(socket.readyState, socket.CLOSING);");
  assert.equal(commands[3].reason, "done");
  emit(commands[0], { type: "wsClose", code: 4001, reason: "done", wasClean: true });
  run("assert.equal(socket.readyState, socket.CLOSED); assert.equal(close.code, 4001); assert.equal(close.wasClean, true);");

  run(`
    const stream = new EventSource('/stream');
    let payload;
    stream.addEventListener('board', event => { payload = [event.data, event.lastEventId]; });
  `);
  emit(commands[4], { type: "sseOpen" });
  emit(commands[4], { type: "sseMessage", event: "board", data: "updated", lastEventId: "42" });
  run("assert.equal(stream.readyState, stream.OPEN); assert.equal(payload.join(':'), 'updated:42');");
  emit(commands[4], { type: "sseError", closed: false });
  run("assert.equal(stream.readyState, stream.CONNECTING); stream.close();");
  emit(commands[4], { type: "sseOpen" });
  run("assert.equal(stream.readyState, stream.CLOSED);");
  assert.deepEqual(commands[5], { op: "sseClose", id: commands[4].id });
});

test("URL query mutation, UTF-8 and English locale formatting work without browser globals", () => {
  createHost().run(`
    const url = new URL('../api/board?q=hello+world&tag=a&tag=b', 'http://127.0.0.1:4810/app/view');
    const params = url.searchParams;
    assert.equal(params.get('q'), 'hello world');
    params.delete('tag', 'a');
    params.set('new', 'été 🚲 +');
    assert.equal(url.href, 'http://127.0.0.1:4810/api/board?q=hello+world&tag=b&new=%C3%A9t%C3%A9+%F0%9F%9A%B2+%2B');
    url.search = '?q=%ED%A0%80&x=%bad';
    assert.equal(url.searchParams, params);
    assert.equal(params.get('q'), '���');
    assert.equal(params.get('x'), '�d');

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const bytes = encoder.encode('\\uFEFFété 🚲\\uD800');
    assert.equal(decoder.decode(bytes.slice(0, 2), { stream: true }), '');
    assert.equal(decoder.decode(bytes.slice(2, bytes.length - 4), { stream: true }), 'été ');
    assert.equal(decoder.decode(bytes.slice(bytes.length - 4)), '🚲�');
    const into = encoder.encodeInto('a🚲', new Uint8Array(4));
    assert.equal(into.read, 1);
    assert.equal(into.written, 1);
    assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.of(0xff)), { name: 'TypeError' });

    const date = new Date(2026, 10, 26, 21, 8, 15);
    assert.equal(new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short' }).format(date), 'Nov 26');
    assert.equal(date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }), '21:08');
    assert.equal((1234).toLocaleString(), '1,234');
    assert.equal(new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(12345), '12.3K');
  `);
});

test("workspace preferences preserve unusual keys and retain the last successful write", () => {
  let persisted = '{"initial":"first"}';
  let writable = true;
  const { run } = createHost({
    __tramePreferences: persisted,
    __trameSavePreferences(next) {
      if (!writable) throw new Error("read-only");
      persisted = next;
    },
  });
  run("localStorage.setItem('__proto__', 42); localStorage.removeItem('initial')");
  assert.equal(run("localStorage.getItem('__proto__')"), "42");
  assert.equal(run("localStorage.length"), 1);
  assert.equal(persisted, '{"__proto__":"42"}');
  writable = false;
  assert.throws(() => run("localStorage.clear()"), /read-only/);
  assert.equal(run("localStorage.key(0)"), "__proto__");
});
