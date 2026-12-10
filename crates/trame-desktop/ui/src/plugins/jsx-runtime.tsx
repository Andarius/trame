import { Children, Fragment, cloneElement, isValidElement, type ElementType, type Key, type ReactElement, type ReactNode } from "react";
import { jsx as element } from "react/jsx-runtime";
import { openInBrowser } from "../api";
import Icon from "../components/lucide";
import { Webview } from "../components/webview";
import { Button, IconButton } from "../ui/ui";
import { Select } from "./web-api-overlays";

export { Fragment };

type Props = Record<string, unknown> & { children?: ReactNode };
type Event = Record<string, unknown> & { defaultPrevented?: boolean };
type Handler = (event: Event) => void;
// host kinds the renderer draws; any other HTML tag maps to one of them
const native = new Set(["div", "span", "button", "input", "textarea", "img", "canvas", "richtext"]);
// HTML's inline-level tags, drawn as spans
const inline = new Set([
  "span", "a", "button", "label", "strong", "b", "em", "i", "small", "code", "kbd", "samp", "var", "time", "abbr", "cite",
  "mark", "q", "s", "del", "ins", "u", "sub", "sup", "dfn", "data", "output", "bdi", "bdo", "img", "input", "textarea",
]);
const DISPLAY = /(^|\s)([\w-]+:)*(flex|inline-flex|grid|inline-grid|block|inline-block|hidden|contents|table)(?=\s|$)/;
const BLOCK = /(^|\s)(flex|grid|block|table)(?=\s|$)/;
const INLINE = /(^|\s)(inline-flex|inline-grid|inline-block|inline)(?=\s|$)/;
const dropped = new Set(["style", "script", "link", "meta", "noscript", "template", "title", "base", "col", "colgroup", "source", "track", "wbr"]);
// read by PluginIcon, never mounted
const shapes = new Set(["path", "circle", "line", "rect", "ellipse", "polyline", "polygon"]);
const FONT = /\bfont-(mono|sans|serif)\b/;
const SIZED = /(^|\s)(flex-\S+|w-\S+|basis-\S+)(?=\s|$)/;
const WEIGHT = /\bfont-(?!mono\b|sans\b|serif\b)/;
// browser and Tailwind preflight defaults a mapped tag would otherwise lose
const defaults: Record<string, [RegExp, string][]> = {
  strong: [[WEIGHT, "font-bold"]], b: [[WEIGHT, "font-bold"]], th: [[WEIGHT, "font-semibold"], [SIZED, "min-w-0 flex-1"]],
  em: [[/\b(not-)?italic\b/, "italic"]], i: [[/\b(not-)?italic\b/, "italic"]],
  code: [[FONT, "font-mono"]], kbd: [[FONT, "font-mono"]], samp: [[FONT, "font-mono"]],
  pre: [[FONT, "font-mono"], [/\bwhitespace-/, "whitespace-pre"]],
  s: [[/\bline-through\b/, "line-through"]], del: [[/\bline-through\b/, "line-through"]],
  u: [[/\bunderline\b/, "underline"]], ins: [[/\bunderline\b/, "underline"]],
  hr: [[/\bborder-/, "border-t border-line"]],
  table: [[/\bflex/, "flex flex-col"]], thead: [[/\bflex/, "flex flex-col"]], tbody: [[/\bflex/, "flex flex-col"]],
  tfoot: [[/\bflex/, "flex flex-col"]], tr: [[/\bflex/, "flex flex-row"]], td: [[SIZED, "min-w-0 flex-1"]],
};

// how a child lays out in its parent's line: text and inline boxes flow, blocks stack; a component is unknown
function level(child: ReactNode): "inline" | "block" | "unknown" {
  if (!isValidElement<Props>(child)) return "inline";
  const className = String(child.props.className ?? "");
  if (INLINE.test(className)) return "inline";
  if (BLOCK.test(className)) return "block";
  if (typeof child.type === "string") return child.type === "span" || inline.has(child.type) ? "inline" : "block";
  if (child.type === Frame) return "block";
  return inlineComponents.has(child.type) ? "inline" : "unknown";
}

// a styled run of plain text, which wraps word by word like the text around it
const BOX = /(^|\s)([\w-]+:)*(p[xytrbl]?-|m[xytrbl]?-|-m[xytrbl]?-|border|bg-|rounded|w-|h-|size-|min-|max-|truncate|ring)/;
function isRun(child: ReactNode): child is ReactElement<Props> {
  if (!isValidElement<Props>(child) || child.type !== "span") return false;
  const { className, children, ...rest } = child.props;
  return !BOX.test(String(className ?? "")) && Object.keys(rest).length === 0 &&
    Children.toArray(children).every((c) => typeof c === "string" || typeof c === "number");
}

// words keep their trailing space and break between one another, as the Markdown reader lays out inline text
function words(text: string, className: string, key: string) {
  return (text.match(/\s*\S+\s*|\s+/g) ?? []).map((word, i) =>
    element("span", { className: `max-w-full shrink-0 whitespace-pre ${className}`.trim(), children: word }, `${key}.${i}`));
}

// the renderer stacks children: inline content flows on lines as in HTML, and inline boxes keep their width
export function flow(tag: string, props: Props): Props {
  const className = String(props.className ?? "");
  const children = Children.toArray(props.children);
  const justify = /(^|\s)text-right(?=\s|$)/.test(className) ? "justify-end" : /(^|\s)text-center(?=\s|$)/.test(className) ? "justify-center" : "";
  if (children.length && children.every((c) => typeof c === "string" || typeof c === "number")) {
    // a long text wraps by words too: the renderer under-measures wrapped text inside flex rows
    const text = children.join("");
    if (text.length < 48 || !/\S\s+\S/.test(text) || tag === "pre" ||
      /(^|\s)([\w-]+:)*(truncate|whitespace-\S+|text-nowrap|line-clamp-\S+|hidden|flex|inline-flex|grid|inline-grid|contents|table|inline-block)(?=\s|$)/.test(className)) return props;
    const block = /(^|\s)block(?=\s|$)/.test(className) || !inline.has(tag);
    return {
      ...props,
      className: `${block ? "flex" : "inline-flex"} flex-row flex-wrap items-baseline ${justify} ${className.replace(/(^|\s)block(?=\s|$)/, " ")}`.replace(/\s+/g, " ").trim(),
      children: words(text, "", "t"),
    };
  }
  if (DISPLAY.test(className) || tag === "pre" || /\bwhitespace-pre/.test(className)) return props;
  if (!children.some((c) => isValidElement(c))) return props;
  const levels = children.map(level);
  const inText = inline.has(tag) || levels.some((l, i) => l === "inline" && !isValidElement(children[i]));
  const lone = children.length === 1 && !inline.has(tag) && levels[0] === "inline";
  if (lone || levels.some((l) => l === "block" || (l === "unknown" && !inText))) {
    // a block's inline boxes size to their content, on the side its text-align says
    if (!children.some((c, i) => isValidElement(c) && levels[i] === "inline")) return props;
    const side = /(^|\s)text-right(?=\s|$)/.test(className) ? "self-end" : /(^|\s)text-center(?=\s|$)/.test(className) ? "self-center" : "self-start";
    return {
      ...props,
      className: `flex flex-col ${className}`.trim(),
      children: children.map((c, i) => isValidElement<Props>(c) && levels[i] === "inline"
        ? cloneElement(c, { className: `${side} ${String(c.props.className ?? "")}`.trim() }) : c),
    };
  }
  if (children.length < 2) return props;
  const display = inline.has(tag) ? "inline-flex" : "flex";
  if (/(^|\s)(truncate|whitespace-nowrap|text-nowrap)(?=\s|$)/.test(className)) {
    return { ...props, className: `${display} flex-row items-baseline ${className}`.trim() };
  }
  return {
    ...props,
    className: `${display} flex-row flex-wrap items-baseline ${justify} ${className}`.replace(/\s+/g, " ").trim(),
    children: children.flatMap((c, i) => typeof c === "string" || typeof c === "number" ? words(String(c), "", `w${i}`)
      : isRun(c) ? words(Children.toArray(c.props.children).join(""), String(c.props.className ?? ""), `r${i}`) : [c]),
  };
}

// CSS box-shadow text as the host's shadow list; a flat inset ring (no offset or blur) becomes a border
function cssShadow(value: string): Record<string, unknown> {
  const shadows: Record<string, unknown>[] = [];
  let ring: Record<string, unknown> = {};
  for (const part of value.split(/,(?![^(]*\))/)) {
    const color = /(#[0-9a-f]{3,8}|(?:rgba?|hsla?|var)\([^)]*\)|\b(?!inset\b)[a-z]+\b)/i.exec(part)?.[1];
    const [x = 0, y = 0, blur = 0, spread = 0] = [...part.matchAll(/(-?[\d.]+)(px)?(?=\s|$|,)/g)].map((m) => Number(m[1]));
    if (!color) continue;
    if (/\binset\b/.test(part)) {
      if (!x && !y && !blur && spread > 0) ring = { borderWidth: spread, borderColor: color };
    } else shadows.push({ offsetX: x, offsetY: y, blurRadius: blur, spreadRadius: spread, color });
  }
  return { ...ring, boxShadow: shadows.length ? shadows : "none" };
}

function withStyle(props: Props) {
  const style = props.style as Record<string, unknown> | undefined;
  if (typeof style?.boxShadow !== "string") return props;
  return { ...props, style: { ...style, ...cssShadow(style.boxShadow) } };
}

function withDefaults(type: string, props: Props) {
  const rules = defaults[type];
  if (!rules) return props;
  const className = String(props.className ?? "");
  const added = rules.filter(([present]) => !present.test(className)).map(([, value]) => value);
  return added.length ? { ...props, className: `${added.join(" ")} ${className}`.trim() } : props;
}

function PluginIcon({ children, width, height, strokeWidth, stroke, fill, ...props }: Props) {
  const paths: [string, Record<string, string | number>][] = [];
  for (const child of Children.toArray(children)) {
    if (!isValidElement<Props>(child) || child.type === "title") continue;
    if (typeof child.type !== "string" || !shapes.has(child.type)) throw new Error("Unsupported SVG shape");
    const attrs = Object.fromEntries(Object.entries(child.props).filter(([, v]) =>
      typeof v === "string" || typeof v === "number")) as Record<string, string | number>;
    paths.push([child.type, { fill: String(fill ?? "currentColor"), ...attrs }]);
  }
  return <Icon {...props} iconNode={paths} size={Number(width || height) || 24}
    color={String(stroke ?? "currentColor")} strokeWidth={Number(strokeWidth ?? (stroke ? 1 : 0))} />;
}

function toggle(props: Props, event: Event) {
  const { checked, defaultChecked, disabled, type, value, onChange } = props;
  const on = Boolean(checked ?? defaultChecked);
  if (disabled || (type === "radio" && on)) return;
  const target = { type, value, checked: !on };
  (onChange as Handler | undefined)?.({ ...event, target, currentTarget: target });
}

// Chromium's checkbox or radio in Trame's copper accent; `passive` inside a label that takes the click
function CheckInput(props: Props) {
  const { type, checked, defaultChecked, disabled, onClick, className = "", passive, id, title } = props;
  const on = Boolean(checked ?? defaultChecked);
  const shape = type === "radio" ? "rounded-full" : "rounded-[3px]";
  const look = on ? "border-copper bg-copper text-white" : "border-ink-faint bg-panel text-transparent";
  const box = `flex size-[13px] shrink-0 items-center justify-center border text-[9px] leading-none ${shape} ${look} ${disabled ? "opacity-40" : ""} ${String(className)}`;
  const mark = type === "radio" ? <span className={`size-[5px] rounded-full ${on ? "bg-white" : ""}`} /> : "✓";
  if (passive) return <span className={box}>{mark}</span>;
  return (
    <button type="button" id={id as string | undefined} title={title as string | undefined} role={String(type)} aria-checked={on}
      disabled={Boolean(disabled)} className={box}
      onClick={(raw: unknown) => {
        const event = raw as Event;
        (onClick as Handler | undefined)?.(event);
        toggle(props, event);
      }}>
      {mark}
    </button>
  );
}

function findCheck(children: ReactNode): ReactElement<Props> | undefined {
  for (const child of Children.toArray(children)) {
    if (!isValidElement<Props>(child)) continue;
    if (child.type === CheckInput) return child;
    if (child.type === Fragment) {
      const found = findCheck(child.props.children);
      if (found) return found;
    }
  }
}

function passiveCheck(child: ReactNode, check: ReactElement<Props>): ReactNode {
  if (!isValidElement<Props>(child)) return child;
  if (child.type === CheckInput && child.props === check.props) return cloneElement(child, { passive: true });
  if (child.type === Fragment) return cloneElement(child, {}, Children.map(child.props.children, (inner) => passiveCheck(inner, check)));
  return child;
}

// a label toggles its checkbox; a box-and-text row becomes a block beside an absolute box, so its text wraps
function CheckLabel({ check, children, className, onClick, ...props }: Props & { check: ReactElement<Props> }) {
  const own = String(className ?? "");
  const row = /(^|\s)(inline-)?flex(?=\s|$)/.test(own) && !/(^|\s)flex-col/.test(own);
  const onLabel = (raw: unknown) => {
    const event = raw as Event;
    (onClick as Handler | undefined)?.(event);
    toggle(check.props, event);
  };
  if (!row) {
    const flowed = flow("label", { className, children: Children.map(children, (child) => passiveCheck(child, check)) });
    return <div {...props} className={flowed.className as string | undefined} onClick={onLabel}>{flowed.children}</div>;
  }
  const gap = Number(/(^|\s)gap(?:-x)?-(\d+(?:\.\d+)?)(?=\s|$)/.exec(own)?.[2] ?? 0) * 4;
  const rest = Children.toArray(children).filter((c) => c !== check && !(isValidElement<Props>(c) && c.props === check.props));
  const content = flow("div", { children: rest });
  const outer = own.replace(/(^|\s)((inline-)?flex|flex-row|items-\S+|gap(-x)?-\S+|justify-\S+)(?=\s|$)/g, " ").replace(/\s+/g, " ").trim();
  const box = cloneElement(check, { passive: true, className: `absolute left-0 top-[2px] ${String(check.props.className ?? "").replace(/(^|\s)m[ty]-\S+/g, "")}` });
  return (
    <div {...props} className={`relative ${outer}`} style={{ ...(props.style as object), paddingLeft: 13 + gap }} onClick={onLabel}>
      {box}
      <div className={content.className as string | undefined}>{content.children as ReactNode}</div>
    </div>
  );
}

function Anchor({ href, target: _target, rel: _rel, download: _download, onClick, children, ...props }: Props) {
  const flowed = flow("a", { className: props.className, children });
  return (
    <button type="button" {...props} className={flowed.className as string | undefined}
      onClick={(raw: unknown) => {
        const event = raw as Event;
        (onClick as Handler | undefined)?.(event);
        if (event.defaultPrevented || typeof href !== "string" || !href || href.startsWith("#")) return;
        void openInBrowser(/^[a-z][a-z0-9+.-]*:/i.test(href) ? href : new URL(href, globalThis.__trameBaseURL).href);
      }}>
      {flowed.children}
    </button>
  );
}

// the web API's controls that are inline boxes in the web UI
const inlineComponents = new Set<unknown>([PluginIcon, Anchor, CheckInput, SelectTag, Button, IconButton]);

function OptionTag(_: Props) {
  return null;
}

// a native <select>: the host's Select over its <option> children
function SelectTag({ value, defaultValue, onChange, children, className, disabled }: Props) {
  const options = Children.toArray(children).flatMap((child) => {
    if (!isValidElement<Props>(child) || child.type !== OptionTag) return [];
    const label = Children.toArray(child.props.children).join("");
    return [{ value: String(child.props.value ?? label), label }];
  });
  return <Select value={String(value ?? defaultValue ?? options[0]?.value ?? "")} options={options}
    className={className as string | undefined}
    onChange={(next) => { if (!disabled) (onChange as Handler | undefined)?.({ target: { value: next }, currentTarget: { value: next } }); }} />;
}

// an iframe's document in the host webview, which measures its own height
function Frame({ srcDoc, src, className, ref }: Props) {
  const shared = { height: "auto" as const, className: className as string | undefined, ref: ref as never };
  return typeof srcDoc === "string" ? <Webview html={srcDoc} {...shared} /> : <Webview src={String(src ?? "")} {...shared} />;
}

export function jsx(type: ElementType, props: Props, key?: Key) {
  if (typeof type !== "string") return element(type, props, key);
  if (native.has(type)) {
    if (type === "img" && typeof props.src === "string" && /^\/(?!\/)/.test(props.src)) {
      props = { ...props, src: new URL(props.src, globalThis.__trameBaseURL).href };
    }
    if (type === "input" && (props.type === "checkbox" || props.type === "radio")) return element(CheckInput, props, key);
    if (type === "input" && props.value != null) props = { ...props, value: String(props.value) };
    props = withStyle(props);
    return element(type, type === "div" || type === "span" || type === "button" ? flow(type, props) : props, key);
  }
  if (type === "svg") return element(PluginIcon, props, key);
  if (shapes.has(type)) return element(type, props, key);
  if (dropped.has(type)) return null;
  if (type === "a") return element(Anchor, props, key);
  if (type === "iframe") return element(Frame, props, key);
  if (type === "select") return element(SelectTag, props, key);
  if (type === "option") return element(OptionTag, props, key);
  if (type === "br") return element("span", { children: "\n" }, key);
  if (type === "label") {
    const check = findCheck(props.children);
    if (check) return element(CheckLabel, { ...props, check }, key);
  }
  const { htmlFor: _for, colSpan: _colSpan, rowSpan: _rowSpan, ...rest } = props;
  return element(inline.has(type) ? "span" : "div", flow(type, withDefaults(type, withStyle(rest))), key);
}
export const jsxs = jsx;
