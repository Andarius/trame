import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { nativeLucide } from "../components/lucide-build.mjs";
import { nativeLayoutEffects } from "../reconciler/react-layout.mjs";

const ui = fileURLToPath(new URL("../../", import.meta.url));
const { outputFiles } = await build({
  absWorkingDir: ui,
  stdin: {
    contents: `
      export * as webApi from "./plugins/web-api";
      export * as pluginJsx from "./plugins/jsx-runtime";
      export * as code from "./plugins/code-commands";
      export * as state from "./plugins/web-api-state";
      export { loadRuntimePlugins } from "./plugins/runtime";
      export { registry, pluginBlocks } from "./plugins";
      export { PluginBlockView } from "./plugins/PluginBlockView";
      export { PluginSlot } from "./plugins/PluginSlot";
      export { render } from "./reconciler";
      export { hostEvents } from "./reconciler/services";
      export { createElement, createRef, createContext, useContext } from "react";
    `,
    resolveDir: fileURLToPath(new URL("../", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "neutral",
  mainFields: ["main"],
  jsx: "automatic",
  jsxImportSource: "@trame/host",
  plugins: [nativeLayoutEffects, nativeLucide],
  define: { "process.env.NODE_ENV": '"production"' },
});
let batches = [];
const scope = {
  module: { exports: {} },
  setTimeout, clearTimeout, queueMicrotask, performance, console, TextEncoder,
  nativeFlushOps: (json) => { batches.push(...JSON.parse(json)); },
};
runInNewContext(outputFiles[0].text, scope, { filename: "web-api-test.bundle.cjs" });
const { webApi, state, render, hostEvents, createElement: h, createRef, createContext, useContext } =
  scope.module.exports;

test("web API exposes the browser entry points and native capability metadata", () => {
  const exports = [
    "Button", "CodeInput", "EmptyState", "EntityIcon", "ErrorNote", "FIELD_LABEL", "Field", "FieldRow", "IconButton",
    "MENU_LABEL", "MenuRow", "Modal", "Popover", "SECTION_LABEL", "Select", "SidebarColumn", "StatusDot",
    "TYPE_GLYPH", "TextArea", "TextInput", "appConfirm", "createPortal", "getPluginSettings", "getPlugins",
    "getProjects", "getUdb", "highlightCode", "listUdbs", "markOfContent", "openInBrowser",
    "openPluginSettings", "savePluginSettings", "setPluginEnabled", "timeAgo", "updatePage",
    "usePluginEnabled", "useResolvedTheme", "version", "capabilities",
  ];
  assert.deepEqual(Object.keys(webApi).sort(), exports.sort());
  assert.equal(webApi.version, 1);
  assert.deepEqual(Array.from(webApi.capabilities).sort(), [
    "block", "card-badge", "code-input", "page-header", "panel", "portal", "settings", "sidebar-column", "theme",
  ]);
  assert.ok(Object.isFrozen(webApi.capabilities));
  assert.equal(webApi.TYPE_GLYPH.relation, "⇄");
  assert.equal(webApi.markOfContent([null, { text: 9 }, { text: "{{trame:issue= }} {{trame:other=2}}" },
    { text: "Text {{trame:issue= one }}" }, { text: "{{trame:issue=two}}" }], "issue"), "one");
  assert.equal(webApi.markOfContent([{ text: "text without a mark" }], "issue"), null);
  const source = "SELECT name FROM users WHERE id=7 -- note";
  const tokens = webApi.highlightCode(source, "sql");
  assert.equal(tokens.map((token) => typeof token === "string" ? token : token.props.children).join(""), source);
  assert.equal(tokens[0].props.className, "text-copper");
  assert.deepEqual(Array.from(webApi.highlightCode(source, "unrecognised")), [source]);
});

test("plugin state and renderer theme update the public hooks", () => {
  const settings = [];
  const unsubscribe = state.subscribePluginSettings((id) => settings.push(id));
  function Probe() {
    return h("span", null, `${webApi.usePluginEnabled("notebook")}:${webApi.useResolvedTheme()}`);
  }
  try {
    batches = [];
    render(h(Probe));
    assert.ok(batches.some(([op, , value]) => op === "setText" && value === "false:light"));
    state.setEnabledPlugins(["notebook"]);
    hostEvents.dispatchEvent(0, "hostTheme", '"dark"');
    assert.ok(batches.some(([op, , value]) => op === "setText" && value === "true:dark"));
    state.markPluginEnabled("notebook", false);
    hostEvents.dispatchEvent(0, "hostTheme", '"light"');
    assert.equal(batches.at(-1)[2], "false:light");
    assert.equal(webApi.openPluginSettings("notebook"), true);
    unsubscribe();
    webApi.openPluginSettings("another");
    assert.deepEqual(settings, ["notebook"]);
  } finally {
    unsubscribe();
    state.setEnabledPlugins([]);
    hostEvents.dispatchEvent(0, "hostTheme", '"light"');
    render(null);
  }
});

test("SidebarColumn keeps React context, mounts in flow, and handles a removed target", () => {
  const column = createRef();
  const source = createRef();
  const row = createRef();
  const context = createContext("unmounted");
  function Row({ count }) {
    return h("span", { ref: row }, `${useContext(context)}:${count}`);
  }
  function scene({ target, slot, count }) {
    return h("div", null,
      target ? h("div", { ref: column }) : null,
      h("div", { ref: source },
        h(context.Provider, { value: "notebook" },
          h(webApi.SidebarColumn, { column: slot }, h(Row, { count })))));
  }
  try {
    render(scene({ target: true, count: 1 }));
    assert.ok(source.current.contains(row.current));
    const slot = column.current;
    batches = [];
    render(scene({ target: true, slot, count: 2 }));
    assert.ok(slot.contains(row.current));
    assert.ok(!source.current.contains(row.current));
    assert.ok(batches.some(([op, , value]) => op === "setText" && value === "notebook:2"));
    assert.ok(batches.some(([op, target, child]) => op === "append" && target === slot.id && child === row.current.id));
    assert.ok(!batches.some(([op, , kind]) => op === "create" && kind === "portal"));
    batches = [];
    render(scene({ target: false, slot, count: 3 }));
    assert.equal(column.current, null);
    assert.ok(!batches.some(([op, , value]) => op === "setText" && value === "notebook:3"));
    batches = [];
    render(null);
    assert.ok(!batches.some(([op, target]) => op === "remove" && target === slot.id));
  } finally {
    render(null);
  }
});

test("TextInput sends a password field to the host, which masks it", () => {
  try {
    batches = [];
    render(h(webApi.TextInput, { type: "password", value: "test secret" }));
    const [, id] = batches.find(([op, , kind]) => op === "create" && kind === "input");
    assert.ok(batches.some(([op, target, props]) => op === "setProps" && target === id && props.type === "password"));
  } finally {
    render(null);
  }
});

test("range and file inputs are native kinds; querySelector finds the first focus target", () => {
  const panel = createRef();
  try {
    batches = [];
    render(h("div", { ref: panel }, h("button", { disabled: true }), h("input", { type: "range", value: "3" }),
      h("input", { type: "file" }), h("button", null)));
    const created = batches.filter(([op]) => op === "create" && op !== "#text");
    assert.deepEqual(created.map(([, , kind]) => kind), ["div", "button", "range", "file", "button"]);
    assert.equal(panel.current.querySelector("input, button:not(:disabled)").id, created[2][1]);
    assert.equal(panel.current.querySelector("button:not(:disabled)").id, created[4][1]);
    assert.equal(panel.current.querySelector("textarea"), null);
  } finally {
    render(null);
  }
});

test("Select searches option labels and project chips and picks with Enter", () => {
  let selected;
  const options = Array.from({ length: 9 }, (_, i) => ({ value: `row-${i}`, label: `Row ${i}` }));
  options[7].chip = { name: "Target project" };
  try {
    batches = [];
    render(h(webApi.Select, { options, value: "", onChange: (value) => { selected = value; } }));
    const [, trigger] = batches.find(([op, , props]) => op === "setProps" && props["aria-expanded"] === false);
    batches = [];
    hostEvents.dispatchEvent(trigger, "onClick", "{}");
    const [, search] = batches.find(([op, , props]) => op === "setProps" && props.placeholder === "Search…");
    hostEvents.dispatchEvent(search, "onChange", '{"target":{"value":"Target project"}}');
    hostEvents.dispatchEvent(search, "onKeyDown", '{"key":"Enter"}');
    assert.equal(selected, "row-7");
    assert.ok(batches.some(([op, id, props]) => op === "setProps" && id === trigger && props["aria-expanded"] === false));
  } finally {
    render(null);
  }
});

test("a failed package, an incompatible block and a stale bundle leave the packages usable", async () => {
  const { registry, pluginBlocks, PluginBlockView, loadRuntimePlugins } = scope.module.exports;
  const urls = [];
  const wasm = "/api/plugins/web/wasm/";
  const scripts = new Map([
    ["/api/plugins", JSON.stringify([null, ...["broken", "future", "cells"].map((id) => ({ id, web: true }))])],
    [wasm + "broken.js", "window.__trameRuntimePlugins.push({id:'partial'}); throw Error('load failed')"],
    [wasm + "future.js", `window.__trameRuntimePlugins.push({id:"future",requires:{version:2,capabilities:["dom"]},
      blocks:[{type:"future-widget",create:()=>({}),View:()=>{throw Error("must not mount")}}]})`],
    [wasm + "cells.js", `window.__trameRuntimePlugins.push({ id:"cells", blocks:[{type:"test-cell", label:"Cell", create:()=>({value:0}),
        View:({block,onPatch,enabled})=>__trame.jsxRuntime.jsx("button",{id:"cell",onClick:()=>onPatch({value:block.value+1}),
          children:(enabled?"enabled ":"disabled ")+block.value})}] })`],
    ["/api/plugins/web/plugins.js", "window.__trameRuntimePlugins.push({id:'notebook'}, {}, {id:'cells', blocks:[{type:'stale'}]})"],
  ]);
  scope.fetch = async (url) => {
    urls.push(url);
    return new Response(scripts.get(url), { status: scripts.has(url) ? 200 : 404 });
  };
  scope.hostEvalScript = (name, source) => runInNewContext(source, scope, { filename: name });
  await loadRuntimePlugins();
  assert.equal(registry.find("partial"), undefined);
  assert.match(registry.failures.get("broken"), /load failed/);
  assert.ok(registry.find("notebook").Panel);
  assert.deepEqual(urls.filter((url) => url.endsWith(".js")), [...scripts.keys()].slice(1));
  assert.deepEqual(Array.from(pluginBlocks(), (b) => b.type), ["test-cell"], JSON.stringify([...registry.failures]));

  const block = { type: "test-cell", id: "saved", value: 4 };
  let updated;
  const change = (i, apply) => { updated = apply([block], i); };
  try {
    batches = [];
    render(h(PluginBlockView, { block: { type: "future-widget" }, index: 0, changeBlock: change }));
    assert.ok(batches.some(([op, , value]) => op === "setText" && String(value).includes("host API v2, dom")));
    batches = [];
    render(h(PluginBlockView, { block, index: 0, changeBlock: change }));
    const id = batches.find(([op, , props]) => op === "setProps" && props.id === "cell")[1];
    assert.ok(batches.some(([op, , value]) => op === "setText" && value === "disabled 4"));
    hostEvents.dispatchEvent(id, "onClick", "{}");
    assert.equal(updated[0].value, 5);
    assert.equal(updated[0].id, "saved");
  } finally { render(null); }
});

test("web API settings and enable requests preserve browser response contracts", async () => {
  const calls = [];
  scope.fetch = async (url, options = {}) => {
    calls.push([url, options.method || "GET", options.body && JSON.parse(options.body)]);
    return Response.json({ enabled: true });
  };
  assert.deepEqual(await webApi.getPluginSettings("demo"), { enabled: true });
  assert.deepEqual(await webApi.savePluginSettings("demo", { count: 5 }), { enabled: true });
  assert.equal((await webApi.setPluginEnabled("demo", true)).status, 200);
  assert.deepEqual(calls, [
    ["/api/plugins/demo/settings", "GET", undefined],
    ["/api/plugins/demo/settings", "POST", { count: 5 }],
    ["/api/plugins/demo/enable", "POST", { enabled: true }],
  ]);
});

test("plugin JSX maps HTML to host kinds and keeps its browser behaviour", async () => {
  const { pluginJsx: { jsx } } = scope.module.exports;
  const opened = [];
  scope.fetch = async (url, options = {}) => {
    opened.push([url, options.body && JSON.parse(options.body)]);
    return Response.json({});
  };
  const created = () => batches.filter(([op]) => op === "create").map(([, , kind]) => kind);
  const propsOf = (predicate) => batches.find(([op, , props]) => op === "setProps" && predicate(props))?.[2];
  const cases = [
    ["unknown tags become blocks and style sheets render nothing",
      jsx("section", { children: [jsx("style", { children: ".x{}" }), jsx("table", { children: jsx("tr", { children: jsx("td", { children: "1" }) }) })] }),
      () => assert.deepEqual(created().filter((k) => k !== "#text"), ["div", "div", "div", "div"])],
    ["inline content flows as words around inline boxes",
      jsx("p", { children: ["Read with ", jsx("code", { children: "kubectl" }), " using your kubeconfig."] }),
      () => {
        assert.match(propsOf((p) => /flex-wrap/.test(p.className ?? "")).className, /^flex flex-row flex-wrap items-baseline/);
        assert.ok(batches.some(([op, , text]) => op === "setText" && text === " using "));
        assert.ok(propsOf((p) => /font-mono/.test(p.className ?? "")));
      }],
    ["an iframe document opens in the webview",
      jsx("iframe", { srcDoc: "<p>out</p>", className: "w-full" }),
      () => assert.ok(created().includes("webview"))],
    ["a remote image is the host's image, which loads it",
      jsx("img", { src: "https://avatars.example.test/a.png", alt: "Ada Lovelace", width: 18 }),
      () => assert.equal(propsOf((p) => p.src).src, "https://avatars.example.test/a.png")],
    ["a flat inset box-shadow is a border",
      jsx("span", { style: { boxShadow: "inset 0 0 0 1.5px var(--color-done)" } }),
      () => assert.deepEqual(propsOf((p) => p.style).style, { borderWidth: 1.5, borderColor: "var(--color-done)", boxShadow: "none" })],
  ];
  for (const [name, element, check] of cases) {
    try {
      batches = [];
      render(element);
      check();
    } catch (error) {
      error.message = `${name}: ${error.message}`;
      throw error;
    } finally { render(null); }
  }

  let checked = false;
  const scene = () => jsx("label", { className: "flex items-start gap-2", children: [
    jsx("input", { type: "checkbox", checked, onChange: (e) => { checked = e.target.checked; } }),
    jsx("span", { children: "Mirror tickets" }),
  ] });
  try {
    batches = [];
    render(scene());
    const label = batches.find(([op, , props]) => op === "setProps" && /relative/.test(props.className ?? ""))[1];
    assert.ok(!batches.some(([op, , props]) => op === "setProps" && props.role === "checkbox"), "the box inside a label is passive");
    hostEvents.dispatchEvent(label, "onClick", "{}");
    assert.equal(checked, true);
    render(scene());
    hostEvents.dispatchEvent(label, "onClick", "{}");
    assert.equal(checked, false);

    batches = [];
    render(jsx("a", { href: "https://cockpit.example.test/ticket/GEN-7", children: "GEN-7" }));
    const link = batches.find(([op, , kind]) => op === "create" && kind === "button");
    hostEvents.dispatchEvent(link[1], "onClick", "{}");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(opened, [["/api/open", { target: "https://cockpit.example.test/ticket/GEN-7" }]]);
  } finally { render(null); }
});

test("code commands edit the lines a selection touches as CodeMirror's do", () => {
  const { code } = scope.module.exports;
  const at = (text) => ({ value: text.replace("|", ""), from: text.indexOf("|"), to: text.indexOf("|") });
  const shown = ({ value, from, to }) => from === to ? value.slice(0, from) + "|" + value.slice(from) : `${value} [${from},${to}]`;
  for (const [name, run, before, after] of [
    ["comment a line", code.toggleLineComment, "    x = |1\ny", "    # x = |1\ny"],
    ["uncomment it", code.toggleLineComment, "    # x = |1", "    x = |1"],
    ["copy a line down", (s) => code.copyLine(s, 1), "a|\nb", "a\na|\nb"],
    ["delete a line", code.deleteLine, "a\nb|\nc", "a\n|c"],
    ["move a line up", (s) => code.moveLine(s, -1), "a\nb|", "b|\na"],
    ["move the first line up: nothing", (s) => code.moveLine(s, -1), "a|\nb", null],
    ["indent", (s) => code.indentLines(s, "    ", 1), "x|", "    x|"],
    ["dedent", (s) => code.indentLines(s, "    ", -1), "      x|", "  x|"],
    ["start a new line", code.insertBlankLine, "  a|b\nc", "  ab\n  |\nc"],
    ["join lines", code.joinLines, "a|\n    b", "a| b"],
    ["toggle the word's case", code.toggleCase, "pri|nt", "PRINT [0,5]"],
    ["match a bracket", code.matchBrace, "f(|a, (b))", "f(a, (b))|"],
  ]) {
    const result = run(at(before));
    assert.equal(result && shown(result), after, name);
  }
  const plain = (value) => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(code.foldRanges("import a\ndef f(x):\n    y = 1\n\n    return y\nz = f(1)"),
    ), [{ from: 18, to: 42 }]);
  assert.deepEqual(plain(code.mapRanges("ab\ncd", "Xab\ncd", [{ from: 2, to: 5 }])), [{ from: 3, to: 6 }]);
  assert.deepEqual(plain(code.mapRanges("ab\ncd", "ab\nXd", [{ from: 2, to: 5 }])), []);
});
