import type { ElementType, JSX as ReactJSX, Key, Ref } from "react";
import { jsx as reactJsx, jsxs as reactJsxs } from "react/jsx-runtime";
import { Webview, type WebviewProps } from "../components/webview";
import type { HostRef } from "./index";
import type { Rect } from "./services";
import type { CanvasShape } from "./canvas";

export { Fragment } from "react/jsx-runtime";

export function jsx(type: ElementType | "webview", props: unknown, key?: Key) {
  return reactJsx(type === "webview" ? Webview : type, props, key);
}

export function jsxs(type: ElementType | "webview", props: unknown, key?: Key) {
  return reactJsxs(type === "webview" ? Webview : type, props, key);
}

/** An image or copied files pasted into a text box, sent before they are read. A paste of text sends `onChange` alone. */
export interface PasteEvent {
  /** The images, each typed by its first bytes; none when no copied file is one. Rejects with a message for the user. */
  files: Promise<File[]>;
  currentTarget: HostRef;
  target: HostRef;
}

type Kind = "button" | "div" | "span" | "input" | "textarea" | "img" | "svg" | "canvas";
type NativeProps<K extends Kind> = Omit<ReactJSX.IntrinsicElements[K], "ref" | "onScroll" | "onPaste"> & {
  ref?: Ref<HostRef>;
  onPaste?: K extends "input" | "textarea" ? (event: PasteEvent) => void : never;
  onLayout?: (bounds: Rect) => void;
  onScroll?: (event: {
    scrollLeft: number;
    scrollTop: number;
    clientWidth: number;
    clientHeight: number;
    scrollWidth: number;
    scrollHeight: number;
  }) => void;
  // find in this box: the renderer highlights the matches of findQuery, findCurrent the current one, and reports the count
  findQuery?: string;
  findCurrent?: number;
  onFind?: (event: { count: number }) => void;
  virtualRowHeight?: number;
  systemTheme?: boolean;
  uiScale?: number;
  dragPreview?: string;
};

export interface EditorSpan {
  start: number;
  end: number;
  color?: string;
  backgroundColor?: string;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  underline?: boolean;
  mono?: boolean;
  chip?: string;
}

export interface EditorSelection {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  selectionDirection: "forward" | "backward" | "none";
  x: number;
  y: number;
  top: number;
  firstLine: boolean;
  lastLine: boolean;
  isComposing: boolean;
  /** the Alt+press that made this selection (0: none), shared by the moves of a drag */
  altClick?: number;
}

export interface EditorEvent extends EditorSelection {
  currentTarget: HostRef;
  target: EditorSelection;
  preventDefault(): void;
  stopPropagation(): void;
}

export interface EditorKeyEvent extends EditorEvent {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  repeat: boolean;
}

type EditorProps = Omit<NativeProps<"textarea">, "children" | "value" | "defaultValue" | "onChange" | "onSelect" | "onKeyDown" | "onCompositionStart" | "onCompositionUpdate" | "onCompositionEnd"> & {
  value?: string;
  defaultValue?: string;
  spans?: readonly EditorSpan[];
  /** further carets and selections, as [anchor, head] UTF-16 offsets */
  extraSelections?: readonly (readonly [number, number])[];
  onChange?: (event: EditorEvent) => void;
  onSelect?: (event: EditorEvent) => void;
  onKeyDown?: (event: EditorKeyEvent) => void;
  onCompositionStart?: (event: EditorEvent & { data: string }) => void;
  onCompositionUpdate?: (event: EditorEvent & { data: string }) => void;
  onCompositionEnd?: (event: EditorEvent & { data: string }) => void;
};

export namespace JSX {
  export type Element = ReactJSX.Element;
  export type ElementType = Kind | "richtext" | "terminal" | "webview" | React.JSXElementConstructor<any>;
  export type LibraryManagedAttributes<C, P> = ReactJSX.LibraryManagedAttributes<C, P>;
  export type IntrinsicAttributes = ReactJSX.IntrinsicAttributes;
  export type ElementChildrenAttribute = ReactJSX.ElementChildrenAttribute;
  export type IntrinsicElements = { [K in Exclude<Kind, "canvas">]: NativeProps<K> } & {
    canvas: Omit<NativeProps<"canvas">, "children" | "width" | "height"> & { draw: readonly CanvasShape[] };
    richtext: EditorProps;
    webview: WebviewProps & IntrinsicAttributes;
    terminal: NativeProps<"div"> & {
      terminalId: string;
      replay?: string; // a read-only terminal showing this ANSI text, no shell behind it
      visible: boolean;
      fontSize: number;
      glyphHinting?: string;
      glyphContrast?: boolean;
      keyBindings?: string;
      clickLinks?: boolean;
      theme?: Record<string, string>;
      onTitle?: (event: { title: string }) => void;
      onReplayGap?: (event: { bytes: number }) => void;
      onLink?: (event: { url: string }) => void;
      // the link under the mouse (`image`: an image path the shell printed) and where the mouse met it; {} once off it
      onLinkHover?: (event: { url?: string; image?: boolean; x?: number; y?: number }) => void;
      onImage?: (event: { path: string }) => void; // an image path clicked
      onExit?: (event: { code: number | null }) => void;
      // a selection ended where the mouse let go (`paste`: the program takes a paste safely), or went away (no x)
      onSelection?: (event: { x?: number; y?: number; paste?: boolean }) => void;
      // its agent was suspended (`since`: epoch seconds, null when restored at launch) or woke
      onSleep?: (event: { asleep: boolean; since?: number | null }) => void;
      onConnection?: (event: {
        state: "connected" | "reconnecting" | "superseded" | "gone" | "stopping";
      }) => void;
    };
  };
}
