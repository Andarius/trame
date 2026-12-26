// The native event dispatcher shares a name with the browser's unrelated global.
export const hostEvents = globalThis as unknown as {
  dispatchEvent(nodeId: number, name: string, payload: string): void;
};

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export const zeroRect = rect([0, 0, 0, 0]);
export function rect([x, y, width, height]: number[]): Rect {
  return { x, y, width, height, left: x, top: y, right: x + width, bottom: y + height };
}

export function command(id: number, name: string, options = {}) {
  globalThis.nativeFlushOps(JSON.stringify([["command", id, { name, ...options }]]));
}

// keydown listeners by window (null: the main one, where `window.addEventListener` registers); `capture`: those
// called before the focused element's own handlers, as a menu's are while a terminal takes every key
type KeyListeners = Map<string | null, Set<(event: any) => void>>;
const keyboard: KeyListeners = new Map();
const capturing: KeyListeners = new Map();
export function addKeyListener(view: string | null, listener: (event: any) => void, capture = false) {
  const listeners = capture ? capturing : keyboard;
  const set = listeners.get(view) ?? new Set();
  listeners.set(view, set.add(listener));
  return () => { set.delete(listener); };
}
export type Resolved = "light" | "dark";
let theme: Resolved = "light";
const themeListeners = new Set<() => void>();
export const resolvedTheme = () => theme;

export function subscribeResolvedTheme(listener: () => void) {
  themeListeners.add(listener);
  return () => { themeListeners.delete(listener); };
}

export function receiveResolvedTheme(next: Resolved) {
  if (next === theme) return;
  theme = next;
  for (const listener of themeListeners) listener();
}

// the node of the app's window that has the keyboard (0: the main one), or null when none has
let activeWindow: number | null = 0;
const activeListeners = new Set<() => void>();
export const activeWindowNode = () => activeWindow;
export function subscribeActiveWindow(listener: () => void) {
  activeListeners.add(listener);
  return () => { activeListeners.delete(listener); };
}
export function receiveActiveWindow(next: number | null) {
  if (next === activeWindow) return;
  activeWindow = next;
  for (const listener of activeListeners) listener();
}

const pendingClipboard = new Map<number, (text: string) => void>();
let nextRequest = 0;

function clipboard(name: string, options = {}) {
  const request = ++nextRequest;
  return new Promise<string>((resolve, reject) => {
    pendingClipboard.set(request, resolve);
    try {
      command(0, name, { ...options, request });
    } catch (error) {
      pendingClipboard.delete(request);
      reject(error);
    }
  });
}

export function receiveClipboard(request: number, text: string) {
  const complete = pendingClipboard.get(request);
  pendingClipboard.delete(request);
  complete?.(text);
}

// A picked or pasted file, whose bytes come with the event in the same order.
export interface PickedFile { name: string; type: string; lastModified: number }
type FileClass = new (parts: BlobPart[], name: string, options?: FilePropertyBag) => File;
let HostFile: FileClass | undefined;
// Hermes has no File; a Blob with a name and a date stands in.
const fileClass = () => HostFile ??= (globalThis as { File?: FileClass }).File ?? class extends Blob {
  readonly name: string;
  readonly lastModified: number;
  constructor(parts: BlobPart[], name: string, options: FilePropertyBag = {}) {
    super(parts, options);
    this.name = String(name);
    this.lastModified = options.lastModified ?? Date.now();
  }
} as unknown as FileClass;

declare global {
  // the bytes that come with the event being handled, by index
  var __trameBytes: (index: number) => ArrayBuffer;
  // Hermes has it; TypeScript's ES2022 library does not
  interface Uint8Array { toBase64(): string }
}

export function pickedFiles(files: PickedFile[]): File[] {
  const File = fileClass();
  return files.map((f, i) => new File([__trameBytes(i)], f.name, { type: f.type, lastModified: f.lastModified }));
}

const pendingPastes = new Map<number, { resolve: (files: File[]) => void; reject: (error: Error) => void }>();

// The files of an `onPaste`, which the host reads after the event.
export function pastedFiles(request: number) {
  return new Promise<File[]>((resolve, reject) => pendingPastes.set(request, { resolve, reject }));
}

export function receivePaste(reply: { request: number; files?: PickedFile[]; error?: string }, mounted: boolean) {
  const pending = pendingPastes.get(reply.request);
  pendingPastes.delete(reply.request);
  const error = mounted ? reply.error : "The text box was closed before the paste was read.";
  if (error !== undefined) pending?.reject(new Error(error));
  else pending?.resolve(pickedFiles(reply.files ?? []));
}

const pendingImages = new Map<number, { resolve: (blob: Blob) => void; reject: (error: Error) => void }>();

// Downscales an encoded image to fit `maxSide` and encodes it as `type` (PNG when it can't): the host's canvas.
export async function resizeImage(image: Blob, { maxSide, type, quality }: { maxSide: number; type: string; quality?: number }) {
  const data = new Uint8Array(await image.arrayBuffer()).toBase64();
  const request = ++nextRequest;
  return new Promise<Blob>((resolve, reject) => {
    pendingImages.set(request, { resolve, reject });
    try {
      command(0, "resizeImage", { request, data, maxSide, type, quality });
    } catch (error) {
      pendingImages.delete(request);
      reject(error);
    }
  });
}

export function receiveImage(reply: { request: number; type?: string; error?: string }) {
  const pending = pendingImages.get(reply.request);
  pendingImages.delete(reply.request);
  if (reply.error !== undefined) pending?.reject(new Error(reply.error));
  else pending?.resolve(new Blob([__trameBytes(0)], { type: reply.type }));
}

const pendingSaves = new Map<number, { resolve: (saved: boolean) => void; reject: (error: Error) => void }>();

// Rasterizes an image (or SVG markup, as "image/svg+xml") to a `size` square PNG and asks the host where to save it; false when cancelled.
export async function saveImage(data: Uint8Array | string, { type, size, name }: { type: string; size: number; name: string }) {
  const bytes = typeof data === "string" ? new Uint8Array(Array.from(unescape(encodeURIComponent(data)), (c) => c.charCodeAt(0))) : data;
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x2000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x2000));
  const request = ++nextRequest;
  return new Promise<boolean>((resolve, reject) => {
    pendingSaves.set(request, { resolve, reject });
    try {
      command(0, "saveImage", { request, data: btoa(binary), type, size, fileName: name });
    } catch (error) {
      pendingSaves.delete(request);
      reject(error);
    }
  });
}

export async function saveTextFile(data: string, name: string) {
  const request = ++nextRequest;
  return new Promise<boolean>((resolve, reject) => {
    pendingSaves.set(request, { resolve, reject });
    try {
      command(0, "saveFile", { request, data, fileName: name });
    } catch (error) {
      pendingSaves.delete(request);
      reject(error);
    }
  });
}

export function receiveSave(reply: { request: number; saved?: boolean; error?: string }) {
  const pending = pendingSaves.get(reply.request);
  pendingSaves.delete(reply.request);
  if (reply.error !== undefined) pending?.reject(new Error(reply.error));
  else pending?.resolve(!!reply.saved);
}

globalThis.window = globalThis as any;
// the app's own window events (`window.dispatchEvent(new Event(...))`), as the native dispatcher holds that name
let events: EventTarget | undefined;
export const windowEvents = () => (events ??= new EventTarget());
window.addEventListener = ((type: string, listener: (event: any) => void, options?: AddEventListenerOptions | boolean) => {
  if (type === "keydown") addKeyListener(null, listener, typeof options === "object" ? options.capture : options);
  else windowEvents().addEventListener(type, listener, options);
}) as typeof window.addEventListener;
window.removeEventListener = ((type: string, listener: (event: any) => void, options?: EventListenerOptions | boolean) => {
  if (type === "keydown") ((typeof options === "object" ? options.capture : options) ? capturing : keyboard).get(null)?.delete(listener);
  else windowEvents().removeEventListener(type, listener);
}) as typeof window.removeEventListener;
Object.assign(globalThis, {
  navigator: {
    ...globalThis.navigator,
    clipboard: {
      readText: () => clipboard("clipboardRead"),
      writeText: (text: string) => clipboard("clipboardWrite", { text: String(text) }).then(() => {}),
    },
  },
});

export function dispatchWindowKey(event: any, capture = false) {
  for (const listener of [...(capture ? capturing : keyboard).get(event.view ?? null) ?? []]) listener(event);
}

let dragData = new Map<string, string>();
export function dataTransfer(start: boolean) {
  if (start) dragData = new Map();
  const data = dragData;
  return {
    get types() {
      return [...data.keys()];
    },
    setData(type: string, value: string) {
      data.set(type, String(value));
    },
    getData(type: string) {
      return data.get(type) ?? "";
    },
    clearData(type?: string) {
      if (type === undefined) data.clear();
      else data.delete(type);
    },
  };
}
