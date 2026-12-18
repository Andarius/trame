import { testPluginScripts } from "./plugins/runtime-self-test";
import { hostEvents } from "./reconciler/services";
import { ChevronDown } from "lucide-react";
import { testHostRefs } from "./reconciler/host-self-test";
import { Suspense, useState } from "react";
import { render, type Op } from "./reconciler";
import { installInputSelfTest } from "./reconciler/input-self-test";

declare global {
  var __TRAME_SELF_TEST_DONE__: boolean | undefined;
}

function check(condition: unknown, description: string): asserts condition {
  if (!condition) throw new Error(`Renderer self-test failed: ${description}`);
}

function nodeId(ops: Op[], id: string): number {
  for (const op of ops) {
    if (op[0] === "setProps" && op[2].id === id) return op[1];
  }
  throw new Error(`Renderer self-test could not find element ${id}`);
}

export function testRenderer() {
  const flush = globalThis.nativeFlushOps;
  const batches: Op[][] = [];
  globalThis.nativeFlushOps = (json) => {
    flush(json);
    batches.push(JSON.parse(json));
  };

  function commit(action: () => void) {
    const index = batches.length;
    action();
    check(batches.length === index + 1, "expected one native batch for the commit");
    return batches[index];
  }

  let lastClickVersion = 0;
  function Counter({ name, version }: { name: string; version: number }) {
    const [count, setCount] = useState(0);
    const increment = (payload: unknown) => {
      lastClickVersion = version;
      const { step } = payload as { step: number };
      setCount((current) => current + step);
    };
    return (
      <div id={name}>
        <button
          id={`button-${name}`}
          className={version === 1 ? "bg-card" : undefined}
          onClick={version === 3 ? undefined : increment}
        >
          {`${name}:${count}`}
        </button>
      </div>
    );
  }

  function scene(left: string[], right: string[], version: number) {
    return (
      <div id="scene">
        <div id="left">{left.map((name) => <Counter key={name} name={name} version={version} />)}</div>
        <div id="right">{right.map((name) => <Counter key={name} name={name} version={version} />)}</div>
      </div>
    );
  }

  const click = (id: number) => hostEvents.dispatchEvent(id, "onClick", '{"step":2}');

  try {
    const initial = commit(() => render(scene(["a", "b", "c", "d"], [], 1)));
    const sceneId = nodeId(initial, "scene");
    const leftId = nodeId(initial, "left");
    const rightId = nodeId(initial, "right");
    const a = nodeId(initial, "a");
    const b = nodeId(initial, "b");
    const d = nodeId(initial, "d");
    const buttonA = nodeId(initial, "button-a");
    check(initial.some(([op, id, child]) => op === "append" && id === 0 && child === sceneId), "root mount");
    check(initial.some((op) => op[0] === "setProps" && op[1] === buttonA && op[2].onClick === true), "serialized handler flag");

    const firstClick = commit(() => click(buttonA));
    check(firstClick.some((op) => op[0] === "setText" && op[2] === "a:2"), "click payload and state update");
    check(Number(lastClickVersion) === 1, "initial handler called");

    const rotated = commit(() => render(scene(["c", "a", "d", "b"], [], 2)));
    check(rotated.some((op) => op[0] === "insert" && op[1] === leftId && op[2] === a && op[3] === d), "keyed insertion");
    check(rotated.some((op) => op[0] === "append" && op[1] === leftId && op[2] === b), "keyed move to end");
    check(rotated.every(([op]) => op !== "create" && op !== "remove"), "keyed move retains native IDs");
    check(rotated.some((op) => op[0] === "setProps" && op[1] === buttonA && !("className" in op[2])), "removed prop omitted from replacement");
    const secondClick = commit(() => click(buttonA));
    check(secondClick.some((op) => op[0] === "setText" && op[2] === "a:4"), "moving a key preserves state");
    check(Number(lastClickVersion) === 2, "updated handler called");

    const moved = commit(() => render(scene(["c", "d", "b"], ["a"], 2)));
    check(moved.some((op) => op[0] === "remove" && op[1] === leftId && op[2] === a), "removed subtree detached");
    const newA = nodeId(moved, "a");
    check(newA !== a && moved.some((op) => op[0] === "append" && op[1] === rightId && op[2] === newA), "new parent mounts its own keyed child");
    const newButtonA = nodeId(moved, "button-a");
    lastClickVersion = 0;
    const batchesBeforeStaleEvent = batches.length;
    click(buttonA);
    check(lastClickVersion === 0 && batches.length === batchesBeforeStaleEvent, "removed subtree listener cleared");
    const remountedClick = commit(() => click(newButtonA));
    check(remountedClick.some((op) => op[0] === "setText" && op[2] === "a:2"), "state starts over under a new parent");

    const disabled = commit(() => render(scene(["c", "d", "b"], ["a"], 3)));
    check(disabled.some((op) => op[0] === "setProps" && op[1] === newButtonA && op[2].onClick === false), "handler removal updates native props");
    const batchesBeforeDisabledEvent = batches.length;
    click(newButtonA);
    check(batches.length === batchesBeforeDisabledEvent, "disabled handler skipped");
    const unmounted = commit(() => render(null));
    check(unmounted.some((op) => op[0] === "remove" && op[1] === 0 && op[2] === sceneId), "root unmount");

    const hits: string[] = [];
    let bubbleTargetMatch = false;
    const nested = commit(() => render(
      <div id="bubble-parent" onClick={(e) => { hits.push("parent"); bubbleTargetMatch = e.target !== e.currentTarget; }}
        onDoubleClick={() => hits.push("parent-dbl")}>
        <button id="bubble-child" onClick={() => hits.push("child")}>Child</button>
        <button id="stop-child" onClick={(e) => { e.stopPropagation(); hits.push("stop"); }}>Stop</button>
        <button id="sibling" onClick={() => hits.push("sibling")}>Sibling</button>
      </div>,
    ));
    hostEvents.dispatchEvent(nodeId(nested, "bubble-child"), "onClick", "{}");
    check(hits.join(",") === "child,parent" && bubbleTargetMatch, "click bubbles to parent with distinct target");
    hits.length = 0;
    hostEvents.dispatchEvent(nodeId(nested, "stop-child"), "onClick", "{}");
    check(hits.join(",") === "stop", "stopPropagation blocks parent onClick");
    hits.length = 0;
    hostEvents.dispatchEvent(nodeId(nested, "bubble-child"), "onDoubleClick", "{}");
    check(hits.join(",") === "parent-dbl", "double-click bubbles to parent");
    commit(() => render(null));

    const pending = new Promise<never>(() => {});
    let renderedProbe = false;
    function Probe() {
      renderedProbe = true;
      return <span id="speculative">Speculative</span>;
    }
    function Pending(): never {
      throw pending;
    }
    const fallback = commit(() => render(
      <Suspense fallback={<span id="fallback">Fallback</span>}>
        <Probe />
        <Pending />
      </Suspense>,
    ));
    check(renderedProbe, "suspended work rendered a speculative element");
    check(fallback.filter(([op]) => op === "create").length === 2, "only fallback and its text created");
    const fallbackId = nodeId(fallback, "fallback");
    const removedFallback = commit(() => render(null));
    check(removedFallback.some((op) => op[0] === "remove" && op[1] === 0 && op[2] === fallbackId), "fallback unmount leaves root empty");

    const icon = commit(() => render(<ChevronDown size={31} strokeWidth={1.5} color="#ab4527" className="ml-2"/>));
    const iconProps = icon.find(op => op[0] === "setProps");
    check(iconProps?.[0] === "setProps" && iconProps[2].className === "ml-2", "Lucide host className");
    const shape = iconProps[2].icon as {paths: [string, { d: string }][]; size: number; strokeWidth: number; color: string};
    check(shape.size === 31 && shape.strokeWidth === 1.5 && shape.color === "#ab4527", "Lucide presentation props");
    check(shape.paths[0][0] === "path" && shape.paths[0][1].d === "m6 9 6 6 6-6", "build-time Lucide path data");
    commit(() => render(null));

    let received: unknown;
    const preview = commit(() => render(
      <webview id="test-preview" html="<h1>Preview source</h1>" onMessage={({ message }) => { received = message; }} />,
    ));
    const previewId = nodeId(preview, "test-preview");
    check(preview.some(([op, id, kind]) => op === "create" && id === previewId && kind === "webview"), "intrinsic creates native webview");
    hostEvents.dispatchEvent(previewId, "onMessage", '{"message":42}');
    check(received === 42, "webview message payload");

    const unavailable = commit(() => hostEvents.dispatchEvent(previewId, "onUnavailable", '{"reason":"Unavailable"}'));
    check(unavailable.some(([op, id, child]) => op === "remove" && id === 0 && child === previewId), "unavailable native view unmounts");
    check(unavailable.some(([op, , value]) => op === "setText" && value === "<h1>Preview source</h1>"), "fallback displays source");
    const browser = batches.length;
    hostEvents.dispatchEvent(nodeId(unavailable, "test-preview-open"), "onClick", "{}");
    const openSource = [["command", 0, {
      name: "openBrowser",
      url: "data:text/html;charset=utf-8,%3Ch1%3EPreview%20source%3C%2Fh1%3E",
    }]];
    check(JSON.stringify(batches[browser]) === JSON.stringify(openSource), "fallback opens the source in the browser");

    const encoded = commit(() => render(<webview src="data:text/html;base64,PGI+T0s8L2I+" forceFallback />));
    check(encoded.some(([op, , value]) => op === "setText" && value === "<b>OK</b>"), "fallback decodes HTML data source");
    commit(() => render(null));
  } finally {
    globalThis.nativeFlushOps = flush;
  }

  testPluginScripts();
  installInputSelfTest();
  testHostRefs();
  testHostScheduling();
}

function testHostScheduling() {
  const cancelled = () => { throw new Error("Renderer self-test fired a cancelled callback"); };
  clearTimeout(setTimeout(cancelled, 0));
  clearInterval(setInterval(cancelled, 1));
  cancelAnimationFrame(requestAnimationFrame(cancelled));

  let timerPassed = false;
  let intervalPassed = false;
  let framePassed = false;
  function finish() {
    if (timerPassed && intervalPassed && framePassed) globalThis.__TRAME_SELF_TEST_DONE__ = true;
  }

  setTimeout((label: string) => {
    const order = [label];
    Promise.resolve().then(() => order.push("promise"));
    queueMicrotask(() => order.push("microtask"));
    setTimeout(() => {
      check(order.join(",") === "timer,promise,microtask", "Promise and microtask run between host timers");
      timerPassed = true;
      finish();
    }, 0);
  }, 0, "timer");

  let repeats = 0;
  const interval = setInterval((label: string) => {
    check(label === "interval", "interval arguments reach the callback");
    repeats++;
    if (repeats !== 2) return;
    clearInterval(interval);
    setTimeout(() => {
      check(repeats === 2, "interval stops after cancellation from its callback");
      intervalPassed = true;
      finish();
    }, 8);
  }, 1, "interval");

  const frameStart = performance.now();
  requestAnimationFrame((timestamp) => {
    check(Number.isFinite(timestamp) && timestamp >= frameStart, "animation frame uses the host clock");
    framePassed = true;
    finish();
  });
}
