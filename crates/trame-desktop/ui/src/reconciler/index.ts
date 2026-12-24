import { receiveDesktopLink } from "../term/trame-links";
import { createContext, type ReactNode, type ReactPortal, useContext, useState, useSyncExternalStore } from "react";
import Reconciler from "react-reconciler";
import {
  ConcurrentRoot, ContinuousEventPriority, DefaultEventPriority, NoEventPriority,
} from "react-reconciler/constants.js";

import { createElement } from "react";
import { flushLayoutEffects } from "./layout";
import {
  hostEvents, windowEvents, command, rect, zeroRect, type Rect, dispatchWindowKey, dataTransfer, receiveClipboard, receiveImage, receiveSave,
  receiveResolvedTheme, pickedFiles, pastedFiles, receivePaste, activeWindowNode, receiveActiveWindow, subscribeActiveWindow,
} from "./services";

const elementKinds = ["div", "span", "button", "input", "textarea", "richtext", "img", "svg", "canvas", "portal", "terminal", "webview", "window"] as const;
type ElementKind = (typeof elementKinds)[number];
const nativeKinds = new Set<ElementKind>(elementKinds);
type Props = Record<string, unknown>;
type EventHandler = (payload: unknown) => void;
type HostNode = ElementNode | TextNode;
type ParentNode = ElementNode | Container;

// the main window's overlay root (id 0), or a `<window>`'s, which takes its id once it is mounted
interface Container {
  kind: "root";
  id: number | undefined;
  children: HostNode[];
}

interface HostNodeState {
  id?: number;
  parent?: ParentNode;
  hidden?: boolean;
}

interface ElementNode extends HostNodeState {
  kind: ElementKind;
  props: Props;
  overlay?: Container;
  nativeProps?: Props;
  instance?: HostRef;
  rect?: Rect;
  scrollTop?: number;
  scrollLeft?: number;
  children: HostNode[];
}

interface TextNode extends HostNodeState {
  kind: "#text";
  text: string;
}

export interface HostRef {
  readonly id: number | undefined;
  scrollTop: number;
  scrollLeft: number;
  getBoundingClientRect(): Rect;
  contains(other?: HostRef | null): boolean;
  focus(): void;
  blur(): void;
  setCaretAtPoint(x: number, y: number): void;
  setCaretOnLine(x: number, edge: "first" | "last"): void;
  setSelectionRange(start: number, end: number, direction?: "forward" | "backward" | "none"): void;
  scrollIntoView(): void;
  scrollTo(options: {top?: number; left?: number} | number, y?: number): void;
  click(): void;
  querySelector(selectors: string): HostRef | null;
  closest(selectors: string): HostRef | null;
}

// `tag` or `tag:not(:disabled)`, comma separated: the subset Popover's focusOnOpen needs.
function matcher(selectors: string) {
  const parts = selectors.split(",").map((part) => {
    const [, tag, enabled] = /^\s*([a-z]+)(:not\(:disabled\))?\s*$/.exec(part) ?? [];
    if (!tag) throw new Error(`Unsupported selector: ${part}`);
    return { tag, enabled: !!enabled };
  });
  return (node: ElementNode) => parts.some(({ tag, enabled }) => node.kind === tag && !(enabled && node.props.disabled));
}

// DOM `closest` for plugin code: tags, `.class` and `[attr]`/`[attr="value"]`; any other selector part never matches
function simpleMatcher(selectors: string) {
  const parts = selectors.split(",").map((part) => {
    const [, tag, cls, attr, value] = /^\s*(?:([a-z]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\])\s*$/.exec(part) ?? [];
    return (node: ElementNode) => tag ? node.kind === tag
      : cls ? String(node.props.className ?? "").split(/\s+/).includes(cls)
      : attr ? node.props[attr] !== undefined && (value === undefined || String(node.props[attr]) === value) : false;
  });
  return (node: ElementNode) => parts.some((test) => test(node));
}

function findFirst(node: ElementNode, matches: (node: ElementNode) => boolean): ElementNode | undefined {
  for (const child of node.children) {
    if (child.kind === "#text") continue;
    if (matches(child)) return child;
    const found = findFirst(child, matches);
    if (found) return found;
  }
  return undefined;
}
function publicInstance(node: ElementNode): HostRef {
  if (node.instance) return node.instance;
  const send = (name: string, options?: object) => {
    if (node.id !== undefined && mountedElements.has(node.id)) command(node.id, name, options);
  };
  const instance: HostRef = {
    get id() { return node.id; },
    get scrollTop() { return node.scrollTop ?? 0; },
    set scrollTop(top) { if (Number.isFinite(top)) { node.scrollTop = Math.max(0, top); send("scrollTo", { top: node.scrollTop }); } },
    get scrollLeft() { return node.scrollLeft ?? 0; },
    set scrollLeft(left) { if (Number.isFinite(left)) { node.scrollLeft = Math.max(0, left); send("scrollTo", { left: node.scrollLeft }); } },
    getBoundingClientRect: () => ({ ...(node.rect ?? zeroRect) }),
    contains(other) {
      let child: ParentNode | undefined = other?.id === undefined ? undefined : mountedElements.get(other.id);
      while (child) {
        if (child === node) return true;
        child = child.kind === "root" ? undefined : child.parent;
      }
      return false;
    },
    focus: () => send("focus"),
    blur: () => send("blur"),
    setCaretAtPoint: (x, y) => { if (Number.isFinite(x) && Number.isFinite(y)) send("setCaretAtPoint", { x, y }); },
    setCaretOnLine: (x, edge) => { if (Number.isFinite(x)) send("setCaretOnLine", { x, edge }); },
    setSelectionRange: (start, end, direction) => {
      if (!Number.isFinite(start) || !Number.isFinite(end)) return;
      send("setSelectionRange", { start: Math.max(0, Math.trunc(start)), end: Math.max(0, Math.trunc(end)), direction });
    },
    scrollIntoView: () => send("scrollIntoView"),
    scrollTo: (options, y) => send("scrollTo", typeof options === "number" ? {left: options, top: y} : options),
    click: () => send("click"),
    querySelector(selectors) {
      const found = findFirst(node, matcher(selectors));
      return found ? publicInstance(found) : null;
    },
    closest(selectors) {
      const matches = simpleMatcher(selectors);
      for (let at: ParentNode | undefined = node; at && at.kind !== "root"; at = at.parent) {
        if (matches(at)) return publicInstance(at);
      }
      return null;
    },
  };
  hostRefs.set(instance, node);
  node.instance = instance;
  return instance;
}

export function scrollElementIntoView(id: string): boolean {
  for (const element of mountedElements.values()) {
    if (element.props.id !== id) continue;
    publicInstance(element).scrollIntoView();
    return true;
  }
  return false;
}

export type Op =
  | ["create", number, HostNode["kind"] | "range" | "file"]
  | ["append" | "remove", number, number]
  | ["insert", number, number, number]
  | ["setProps", number, Props]
  | ["setText", number, string];

declare global {
  var nativeFlushOps: (json: string) => void;
  var __TRAME_SELF_TEST__: boolean | undefined;
}

const container: Container = { kind: "root", id: 0, children: [] };
const mountedElements = new Map<number, ElementNode>();
const hostRefs = new WeakMap<HostRef, ElementNode>();
const hostContext = {};
const isEventProp = /^on[A-Z]/;
const continuousEvents = new Set(["onMouseEnter", "onMouseLeave", "onMouseMove"]);
let lastId = 0;
let revision = 0;
let batch: Op[] | undefined;
let updatePriority = NoEventPriority;

function emit(op: Op) {
  if (!batch) throw new Error("Renderer mutation outside a React commit");
  batch.push(op);
}

// Plain objects and arrays (inline `style={{}}`) compare by content: a rebuilt equal value is no op.
function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  const array = Array.isArray(a);
  if (array !== Array.isArray(b)) return false;
  if (!array && (Object.getPrototypeOf(a) !== Object.prototype || Object.getPrototypeOf(b) !== Object.prototype)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && sameValue(left[key], right[key]));
}

function syncProps(node: ElementNode, id: number) {
  const next = Object.fromEntries(
    Object.entries(node.props)
      .filter(([name]) => name !== "children" && name !== "ref" && name !== "key" && name !== "onLayout" && name !== "overlay")
      .map(([name, value]) => [
        name,
        isEventProp.test(name) ? typeof value === "function"
          // React writes a numeric input value as text.
          : (name === "value" || name === "defaultValue") && typeof value === "number" ? String(value)
          : value,
      ]),
  );
  if (node.props.ref != null || typeof node.props.onLayout === "function") next.measure = true;
  if (node.hidden) next.style = { ...(next.style as object | undefined), display: "none" };

  const previous = node.nativeProps;
  const keys = Object.keys(next);
  if (!previous || keys.length !== Object.keys(previous).length || keys.some(
    (key) => !Object.prototype.hasOwnProperty.call(previous, key) || !sameValue(previous[key], next[key]),
  )) {
    node.nativeProps = next;
    emit(["setProps", id, next]);
  }
}

// Range and file inputs are their own native kinds; other inputs are text editors.
const nativeKind = (node: HostNode) =>
  node.kind === "input" && (node.props.type === "range" || node.props.type === "file")
    ? node.props.type as "range" | "file"
    : node.kind;

// React may abandon render-phase nodes. Allocate native IDs only on placement.
function materialize(node: HostNode): number {
  if (node.id !== undefined) return node.id;
  const id = ++lastId;
  node.id = id;
  emit(["create", id, nativeKind(node)]);
  if (node.kind === "#text") {
    emit(["setText", id, node.hidden ? "" : node.text]);
  } else {
    mountedElements.set(id, node);
    syncProps(node, id);
    for (const child of node.children) {
      child.parent = node;
      emit(["append", id, materialize(child)]);
    }
    if (node.overlay) {
      // a window's portals placed before it was
      node.overlay.id = id;
      for (const child of node.overlay.children) emit(["append", id, materialize(child)]);
      windows.set(node.props.name as string, node);
    }
  }
  return id;
}

function detachChild(child: HostNode) {
  const parent = child.parent;
  if (parent) parent.children.splice(parent.children.indexOf(child), 1);
  child.parent = undefined;
}

function mountedId(parent?: ParentNode): number | undefined {
  if (parent?.kind === "root") return parent.id;
  const id = parent?.id;
  return id !== undefined && mountedElements.has(id) ? id : undefined;
}

function placeChild(parent: ParentNode, child: HostNode, before?: HostNode) {
  const parentId = mountedId(parent);
  if (before && (before.parent !== parent || (parentId !== undefined && before.id === undefined))) {
    throw new Error("Invalid React placement target");
  }
  if (child === before) return;

  detachChild(child);
  child.parent = parent;
  if (before) {
    parent.children.splice(parent.children.indexOf(before), 0, child);
  } else {
    parent.children.push(child);
  }
  // A portal's host target can unmount before React commits the portal's own subtree.
  if (parentId === undefined) return;
  const id = materialize(child);
  if (before?.id !== undefined) {
    emit(["insert", parentId, id, before.id]);
  } else {
    emit(["append", parentId, id]);
  }
}

function forgetSubtree(node: HostNode) {
  if (node.kind !== "#text") {
    if (focusedInput === node) focusedInput = undefined;
    if (node.overlay) {
      node.overlay.id = undefined;
      if (windows.get(node.props.name as string) === node) windows.delete(node.props.name as string);
    }
    if (node.id !== undefined) mountedElements.delete(node.id);
    node.rect = undefined;
    for (const child of node.children) forgetSubtree(child);
  }
}

function removeChild(parent: ParentNode, child: HostNode) {
  const parentId = mountedId(parent);
  if (child.parent !== parent || (parentId !== undefined && child.id === undefined)) {
    throw new Error("Invalid React deletion target");
  }
  if (parentId !== undefined && child.id !== undefined) emit(["remove", parentId, child.id]);
  detachChild(child);
  forgetSubtree(child);
}

function setHidden(node: HostNode, hidden: boolean) {
  node.hidden = hidden;
  if (node.id === undefined || mountedId(node.parent) === undefined) return;
  if (node.kind === "#text") {
    emit(["setText", node.id, hidden ? "" : node.text]);
  } else {
    syncProps(node, node.id);
  }
}

type MutationConfig = Reconciler.HostConfig<
  ElementKind, Props, ParentNode, ElementNode, TextNode, never, never, never, never, HostRef,
  typeof hostContext, never, number, -1, null, null, never, never, never, never
>;

const hostConfig = {
  isPrimaryRenderer: true,
  supportsMutation: true,
  supportsPersistence: false,
  supportsHydration: false,
  supportsMicrotasks: true,
  scheduleMicrotask: queueMicrotask,
  scheduleTimeout: setTimeout,
  cancelTimeout: clearTimeout,
  noTimeout: -1 as const,
  getRootHostContext: () => hostContext,
  getChildHostContext: () => hostContext,
  getPublicInstance: publicInstance,
  preparePortalMount() {},
  prepareForCommit() {
    batch = [];
    return null;
  },
  resetAfterCommit() {
    const committed = batch;
    batch = undefined;
    globalThis.nativeFlushOps(JSON.stringify(committed));
    revision++;
  },
  createInstance(kind: ElementKind, props: Props): ElementNode {
    return { kind, props, children: [], overlay: kind === "window" ? props.overlay as Container : undefined };
  },
  createTextInstance(text: string): TextNode {
    return { kind: "#text", text };
  },
  appendInitialChild(parent: ElementNode, child: HostNode) {
    parent.children.push(child);
  },
  finalizeInitialChildren: () => false,
  shouldSetTextContent(kind: ElementKind, props: Props) {
    if (!nativeKinds.has(kind)) throw new Error(`Unsupported native element <${kind}>`);
    return false;
  },
  appendChild: placeChild,
  appendChildToContainer: placeChild,
  insertBefore: placeChild,
  insertInContainerBefore: placeChild,
  removeChild,
  removeChildFromContainer: removeChild,
  clearContainer(root: ParentNode) {
    for (const child of [...root.children]) removeChild(root, child);
  },
  commitUpdate(node: ElementNode, _kind: ElementKind, _previous: Props, next: Props) {
    node.props = next;
    const id = mountedId(node);
    if (id !== undefined) syncProps(node, id);
  },
  commitTextUpdate(node: TextNode, _previous: string, next: string) {
    node.text = next;
    if (node.id !== undefined && !node.hidden && mountedId(node.parent) !== undefined) emit(["setText", node.id, next]);
  },
  hideInstance: (node: ElementNode) => setHidden(node, true),
  unhideInstance: (node: ElementNode) => setHidden(node, false),
  hideTextInstance: (node: TextNode) => setHidden(node, true),
  unhideTextInstance: (node: TextNode) => setHidden(node, false),
  detachDeletedInstance() {},
  shouldAttemptEagerTransition: () => false,
  setCurrentUpdatePriority(priority: number) {
    updatePriority = priority;
  },
  getCurrentUpdatePriority: () => updatePriority,
  resolveUpdatePriority: () => updatePriority || DefaultEventPriority,
  HostTransitionContext: createContext(null),
  NotPendingTransition: null,
  resetFormInstance() {},
  maySuspendCommit: () => false,
  maySuspendCommitOnUpdate: () => false,
  maySuspendCommitInSyncRender: () => false,
  startSuspendingCommit: () => null,
  suspendInstance() {},
  waitForCommitToBeReady: () => null,
} satisfies Partial<Omit<MutationConfig, "HostTransitionContext">> & { HostTransitionContext: React.Context<null> };

// The public typings also require hooks for hydration, forms and devtools.
const reconciler = Reconciler(hostConfig as unknown as MutationConfig);
const reportError = (error: unknown) => console.error(error);
let reportUncaughtError = (error: unknown) => {
  setTimeout(() => { throw error; }, 0);
};
const root = reconciler.createContainer(
  container, ConcurrentRoot, null, false, null, "",
  (error: unknown) => reportUncaughtError(error), reportError, reportError, () => {}, null,
);

function runSync(action: () => void) {
  const previousReporter = reportUncaughtError;
  let failure: { error: unknown } | undefined;
  reportUncaughtError = (error) => { failure ??= { error }; };
  try {
    reconciler.flushSyncFromReconciler(action);
  } finally {
    reportUncaughtError = previousReporter;
  }
  if (failure) throw failure.error;
}

export function render(node: ReactNode) {
  runSync(() => reconciler.updateContainer(node, root, null, null));
}

export const overlayRoot: Container = { kind: "root", id: 0, children: [] };
// the overlay root of the window a component renders in
const OverlayContext = createContext<Container>(overlayRoot);
function WindowOverlay({ children }: { children: ReactNode }) {
  return reconciler.createPortal(createElement("portal", null, children), useContext(OverlayContext), null, null) as unknown as ReactNode;
}
// `overlayRoot` (the default) is the overlay of the window the portal renders in
export function createPortal(children: ReactNode, target: HostRef | Container = overlayRoot, key?: string) {
  if (target === overlayRoot) return createElement(WindowOverlay, { key, children }) as unknown as ReactPortal;
  const host = hostRefs.get(target as HostRef);
  if (!host) throw new Error("Expected a native portal target");
  // React and react-reconciler expose different public types for this same portal.
  return reconciler.createPortal(children, host, null, key) as unknown as ReactPortal;
}

// Windows of their own: a `<window>` element's subtree shows in a second OS window, with its own overlays,
// focus and keys; `view` names it for the components inside (null: the main window).
const ViewContext = createContext<string | null>(null);
export const useView = () => useContext(ViewContext);
const windows = new Map<string, ElementNode>();
export function HostWindow({ name, title, badge, width, height, onClose, children }: {
  name: string; // unique, like window.open's
  title: string;
  badge?: { id: string; name: string; image: string | null; color: string | null }; // on its taskbar icon (Linux)
  width?: number;
  height?: number;
  onClose: () => void; // the user closed it: unmount the element to let it close
  children: ReactNode;
}) {
  const [overlay] = useState<Container>(() => ({ kind: "root", id: undefined, children: [] }));
  return createElement("window", { name, title, badge, width, height, onClose, overlay },
    createElement(ViewContext.Provider, { value: name }, createElement(OverlayContext.Provider, { value: overlay }, children)));
}
// raises a mounted window
// whether the window this renders in is the one with the keyboard
export function useWindowFocused() {
  const view = useView();
  const active = useSyncExternalStore(subscribeActiveWindow, activeWindowNode);
  return active !== null && (view === null ? active === 0 : windows.get(view)?.id === active);
}
export function activateWindow(name: string) {
  const node = windows.get(name);
  if (node?.id !== undefined) command(node.id, "activate");
}
// the window an event's node shows in (null: the main one)
function viewOf(node: ElementNode | undefined): string | null {
  for (let at: ParentNode | undefined = node; at && at.kind !== "root"; at = at.parent) {
    if (at.kind === "window") return at.props.name as string;
  }
  return null;
}

let measured = new Set<ElementNode>();
let dragSource: ElementNode | undefined;
let focusedInput: ElementNode | undefined;
export function textInputFocused() {
  return focusedInput !== undefined;
}
hostEvents.dispatchEvent = (nodeId, name, payloadJSON) => {
  if (typeof nodeId !== "number") return windowEvents().dispatchEvent(nodeId as unknown as Event);
  const payload = JSON.parse(payloadJSON);
  if (name === "hostLayout") {
    const next = new Set<ElementNode>();
    const changes: Array<() => void> = [];
    for (const [id, ...values] of payload) {
      const node = mountedElements.get(id);
      if (node) {
        next.add(node);
        const old = node.rect;
        const bounds = rect(values);
        node.rect = bounds;
        const onLayout = node.props.onLayout;
        if (typeof onLayout === "function" && (old?.width !== bounds.width || old.height !== bounds.height)) {
          changes.push(() => onLayout(bounds));
        }
        node.scrollLeft = values[4];
        node.scrollTop = values[5];
      }
    }
    for (const node of measured) if (!next.has(node)) node.rect = undefined;
    measured = next;
    const current = revision;
    runSync(() => {
      for (const change of changes) change();
      flushLayoutEffects(() => revision === current);
    });
    return;
  }
  if (name === "hostOpenLink") {
    receiveDesktopLink(payload);
    return;
  }
  if (name === "hostClipboard") {
    receiveClipboard(payload.request, payload.text);
    return;
  }
  if (name === "hostImage") {
    receiveImage(payload);
    return;
  }
  if (name === "hostPaste") {
    receivePaste(payload, mountedElements.has(nodeId));
    return;
  }
  if (name === "hostSave") {
    receiveSave(payload);
    return;
  }
  if (name === "hostTheme") {
    runSync(() => receiveResolvedTheme(payload));
    return;
  }
  if (name === "hostActive") {
    runSync(() => receiveActiveWindow(payload.window));
    return;
  }
  if (!isEventProp.test(name)) return;
  const node = mountedElements.get(nodeId) ?? (name === "onDragEnd" && dragSource?.id === nodeId ? dragSource : undefined);
  if (name === "onFocus" && (node?.kind === "input" || node?.kind === "textarea" || node?.kind === "richtext")) focusedInput = node;
  if (name === "onBlur" && node === focusedInput) focusedInput = undefined;
  if (name === "onDragStart") dragSource = node;
  const handler = node?.props[name];
  const drag = name.startsWith("onDrag") || name === "onDrop";
  const bubbles = name === "onKeyDown" || name === "onClick" || name === "onDoubleClick";
  const transfer = drag ? dataTransfer(name === "onDragStart") : undefined;
  if (typeof handler !== "function" && !bubbles && name !== "onDragEnd") return;
  if ((name === "onScroll" || name === "onWheel") && node && payload.scrollLeft !== undefined) {
    node.scrollLeft = payload.scrollLeft;
    node.scrollTop = payload.scrollTop;
  }
  if (name === "onChange" && payload.target?.files) payload.target.files = pickedFiles(payload.target.files);
  if (name === "onPaste") payload.files = pastedFiles(payload.request);
  const currentTarget = node && publicInstance(node);
  const event = {
    ...payload, currentTarget, target: payload.target ?? currentTarget, dataTransfer: transfer, view: viewOf(node),
    propagationStopped: false, stopPropagation() { this.propagationStopped = true; },
    defaultPrevented: false, preventDefault() { this.defaultPrevented = true; },
  };
  const invoke = () => {
    if (name === "onKeyDown") dispatchWindowKey(event, true);
    if (!event.propagationStopped && typeof handler === "function") (handler as EventHandler)(event);
    if (bubbles) {
      // up to this window's root: keys never into the window that opened it, clicks not out of a `<portal>` either
      const edge = (n: typeof node) => n?.kind === "window" || (name !== "onKeyDown" && n?.kind === "portal");
      let parent = edge(node) ? undefined : node?.parent;
      while (!event.propagationStopped && parent && parent.kind !== "root") {
        const listener = parent.props[name];
        if (typeof listener === "function" && (name === "onKeyDown" || !parent.props.disabled)) {
          event.currentTarget = publicInstance(parent);
          (listener as EventHandler)(event);
        }
        parent = edge(parent) ? undefined : parent.parent;
      }
      if (name === "onKeyDown" && !event.propagationStopped) dispatchWindowKey(event);
    }
    if (event.defaultPrevented && (name === "onKeyDown" || name === "onMouseDownCapture" || name === "onMouseDown")) {
      nativeFlushOps('[["preventDefault",0]]');
    }
  };
  try {
    if (!continuousEvents.has(name)) { runSync(invoke); return; }
    const previousPriority = updatePriority;
    updatePriority = ContinuousEventPriority;
    try { invoke(); } finally { updatePriority = previousPriority; }
  } finally {
    if (name === "onDragEnd") { dragSource = undefined; transfer?.clearData(); }
  }
};
