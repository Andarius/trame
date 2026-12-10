import { createElement, useEffect, useMemo, useState, type CSSProperties, type Ref } from "react";
import type { HostRef } from "../reconciler";
import { command } from "../reconciler/services";

type DiagramKind = "mermaid" | "excalidraw";

interface PresentationProps {
  id?: string;
  className?: string;
  style?: CSSProperties;
  ref?: Ref<HostRef>;
}

export type WebviewProps = PresentationProps & {
  height?: number | "auto";
  browserUrl?: string;
  forceFallback?: boolean;
  fallbackReason?: string;
  onMessage?: (event: { message: unknown }) => void;
  onUnavailable?: (event: { reason: string }) => void;
} & (
  | { html: string; src?: never; kind?: DiagramKind; nativeHtml?: string; appUrl?: never }
  | { src: string; html?: never; kind?: never; nativeHtml?: never; appUrl?: never }
  // a plugin page on Trame's backend that fills the box and takes input, like an iframe
  | { appUrl: string; onLocation?: (event: { url: string }) => void; html?: never; src?: never; kind?: never; nativeHtml?: never }
);

type ReportResult = { url: string } & ({ html: string } | { reason: string });
type NativeFailure = { html?: string; src?: string; kind?: DiagramKind; reason?: string };

const dataHtmlHeader = /^data:text\/html(?:;[^,]*)?,/i;
const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const sourceLimit = 12_000;

function resolveReport(src: string | undefined): string | undefined {
  if (!src || !globalThis.__trameBaseURL) return;
  try {
    const base = new URL(globalThis.__trameBaseURL);
    const url = new URL(src, base);
    if (url.origin !== base.origin || url.username || url.password) return;
    if (/^\/report\/[^/]+$/.test(url.pathname) || url.pathname === "/report-file" && url.searchParams.get("path")) {
      return url.href;
    }
  } catch {
    return undefined;
  }
}

export function isWebviewSource(src: string): boolean {
  return dataHtmlHeader.test(src) || resolveReport(src) !== undefined;
}

function readDataSource(src: string): string {
  const header = dataHtmlHeader.exec(src)?.[0];
  if (!header) return src;
  try {
    const payload = decodeURIComponent(src.slice(header.length).split("#", 1)[0]);
    if (!/;base64,$/i.test(header)) return payload;
    const compact = payload.replace(/[\t\n\f\r ]/g, "");
    const encoded = compact.length % 4 === 0 ? compact.replace(/={1,2}$/, "") : compact;
    if (!/^[A-Za-z\d+/]*$/.test(encoded) || encoded.length % 4 === 1) return src;
    const bytes = new Uint8Array(Math.floor(encoded.length * 3 / 4));
    let buffer = 0;
    let bits = 0;
    let written = 0;
    for (const char of encoded) {
      buffer = (buffer << 6) | base64Alphabet.indexOf(char);
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        bytes[written++] = buffer >>> bits;
      }
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return src;
  }
}

function browserDocument(html: string, kind?: DiagramKind): string {
  const content = kind
    ? `<!doctype html><meta charset="utf-8"><title>Diagram source</title><pre>${html.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</pre>`
    : html;
  return `data:text/html;charset=utf-8,${encodeURIComponent(content)}`;
}

export function Webview(props: WebviewProps) {
  return props.appUrl === undefined ? <DocumentView {...props} /> : <AppView {...props} />;
}

function AppView({
  appUrl, onLocation, browserUrl, forceFallback, fallbackReason, onUnavailable, id, className, style, ref,
}: Extract<WebviewProps, { appUrl: string }>) {
  const [failure, setFailure] = useState<{ url: string; reason: string }>();
  const reason = forceFallback ? fallbackReason ?? "Embedded page disabled" : failure?.url === appUrl ? failure.reason : undefined;
  if (reason === undefined) {
    return createElement("webview", {
      id, className, style, ref, appUrl, onLocation,
      onUnavailable: (event: { reason: string }) => {
        setFailure({ url: appUrl, reason: event.reason });
        onUnavailable?.(event);
      },
    });
  }
  return (
    <div id={id} style={style} className={`flex min-w-0 flex-col items-start gap-2 bg-panel p-3 ${className ?? ""}`}>
      <span className="text-xs text-ink-muted">{reason}</span>
      <button id={id ? `${id}-open` : undefined}
        className="shrink-0 rounded border border-line px-2 py-1 text-xs hover:bg-well focus-visible:ring-2 focus-visible:ring-blue-500"
        onClick={() => command(0, "openBrowser", { url: browserUrl ?? appUrl })}>
        Open in browser
      </button>
    </div>
  );
}

function DocumentView({
  html, src, kind, height = "auto", browserUrl, forceFallback, fallbackReason, nativeHtml, onMessage, onUnavailable, ...presentation
}: Exclude<WebviewProps, { appUrl: string }>) {
  const dataSrc = src && dataHtmlHeader.test(src) ? src : undefined;
  const report = useMemo(() => dataSrc ? undefined : resolveReport(src), [src, dataSrc]);
  const [loaded, setLoaded] = useState<ReportResult>();
  const result = loaded?.url === report ? loaded : undefined;
  const markup = result && "html" in result ? result.html : html;
  const [failure, setFailure] = useState<NativeFailure>({ html: markup, src: dataSrc, kind });
  const matchingFailure = failure.html === markup && failure.src === dataSrc && failure.kind === kind;
  if (!matchingFailure) setFailure({ html: markup, src: dataSrc, kind });

  useEffect(() => {
    if (!report || forceFallback) return;
    const controller = new AbortController();
    const load = async () => {
      try {
        const response = await fetch(report, { signal: controller.signal });
        if (!response.ok) throw new Error(`Report returned HTTP ${response.status}`);
        const mime = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
        if (mime !== "text/html") throw new Error("Report did not return HTML");
        const content = await response.text();
        if (!controller.signal.aborted) setLoaded({ url: report, html: content });
      } catch (error) {
        if (!controller.signal.aborted) {
          setLoaded({ url: report, reason: error instanceof Error ? error.message : "Report could not be loaded" });
        }
      }
    };
    void load();
    return () => controller.abort();
  }, [forceFallback, report]);

  const unavailable = matchingFailure ? failure.reason : undefined;
  if (!forceFallback && unavailable === undefined && (markup !== undefined || dataSrc !== undefined)) {
    return createElement("webview", {
      ...presentation,
      html: markup,
      nativeHtml,
      src: dataSrc,
      webviewHeight: height,
      webviewKind: kind,
      onMessage,
      onUnavailable: (event: { reason: string }) => {
        setFailure({ html: markup, src: dataSrc, kind, reason: event.reason });
        onUnavailable?.(event);
      },
    });
  }

  const loading = !forceFallback && report !== undefined && result === undefined;
  const reason = forceFallback ? fallbackReason ?? "Preview disabled" : unavailable ?? (result && "reason" in result ? result.reason : undefined);
  const source = markup ?? (dataSrc ? readDataSource(dataSrc) : src);
  const external = src && /^https?:\/\//i.test(src) ? src : undefined;
  const open = browserUrl ?? report ?? dataSrc ?? external;
  return (
    <div {...presentation} className={`flex min-w-0 shrink-0 flex-col gap-2 bg-panel p-3 ${presentation.className ?? ""}`}>
      <div className="flex flex-row items-center justify-between gap-2">
        <span className="text-sm font-semibold">{loading ? "Loading preview…" : `${kind === "mermaid" ? "Mermaid" : kind === "excalidraw" ? "Excalidraw" : "HTML"} source`}</span>
        {!loading && (open || markup !== undefined) && (
          <button
            id={presentation.id ? `${presentation.id}-open` : `open-${kind ?? "html"}-in-browser`}
            className="shrink-0 rounded border border-line px-2 py-1 text-xs hover:bg-well focus-visible:ring-2 focus-visible:ring-blue-500"
            onClick={() => command(0, "openBrowser", { url: open ?? browserDocument(markup ?? "", kind) })}
          >
            Open in browser
          </button>
        )}
      </div>
      {!loading && (
        <>
          <span className="text-xs text-ink-muted">{reason ?? "Unsupported preview source"}</span>
          {source !== undefined && (
            <div className="max-h-32 overflow-y-auto rounded bg-well px-2 py-1">
              <span className="whitespace-pre-wrap break-words font-mono text-xs text-ink-soft">{source.slice(0, sourceLimit)}</span>
            </div>
          )}
          {source && source.length > sourceLimit && <span className="text-xs text-ink-muted">Source preview truncated</span>}
        </>
      )}
    </div>
  );
}
