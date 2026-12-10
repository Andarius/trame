import { createContext, useContext, useMemo, useRef, useState } from "react";
import { openInBrowser } from "../api";
import { isWebviewSource } from "../components/webview";
import { htmlBlockDocument, htmlDataReceiver, htmlSourceError } from "../components/html-block";
import { CodeSource } from "./md-highlight";

export const RichBlockContext = createContext<string | undefined>(undefined);

function embedTarget(source: string) {
  try {
    const url = new URL(source.trim());
    if (url.protocol === "https:" && url.hostname && !url.username && !url.password) return url.href;
  } catch {
    // An invalid embed can still be viewed on its page.
  }
}

function HtmlPreview({ source, data, height, className, onData }: {
  source: string;
  data?: unknown;
  height?: number;
  className: string;
  onData?: (data: unknown) => void;
}) {
  const callback = useRef(onData);
  callback.current = onData;
  const [receive] = useState(() => htmlDataReceiver(value => callback.current?.(value)));
  const error = useMemo(() => htmlSourceError(source), [source]);
  const document = useMemo(() => error ? undefined : htmlBlockDocument(source, data), [source, data, error]);
  return <webview html={source} nativeHtml={document} height={height} className={className}
    forceFallback={!!error} fallbackReason={error}
    onMessage={onData ? ({ message }) => receive(message) : undefined} />;
}

export function RichBlock({ kind, source, height, data, onData }: {
  kind: string; source: string; height?: number; data?: unknown; onData?: (data: unknown) => void;
}) {
  const pageUrl = useContext(RichBlockContext);
  const target = (kind === "embed" ? embedTarget(source) : undefined) ?? pageUrl;
  const [failed, setFailed] = useState(false);
  const previewClass = "my-1 w-full overflow-hidden rounded-lg border border-line bg-panel";
  if (kind === "html") return <HtmlPreview key={source} source={source} data={data} height={height} className={previewClass} onData={onData} />;
  if (kind === "mermaid" || kind === "excalidraw") {
    const browserUrl = pageUrl && globalThis.__trameBaseURL ? new URL(pageUrl, globalThis.__trameBaseURL).href : undefined;
    return <webview kind={kind} html={source} height={height} className={previewClass} browserUrl={browserUrl} />;
  }
  if (kind === "embed") {
    const src = source.trim();
    if (isWebviewSource(src)) {
      return <webview src={src} height={height} className={previewClass} />;
    }
  }
  return (
    <div className="my-1 flex min-w-0 flex-col rounded-lg border border-line bg-panel">
      <div className="flex flex-row flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2">
        <span className="font-mono text-xs text-ink-muted">{kind}</span>
        <button
          id={`open-${kind}-in-browser`}
          type="button"
          disabled={!target}
          className="rounded-md border border-chipline px-2 py-1 text-xs text-ink-soft hover:bg-hover disabled:opacity-40"
          onClick={(event) => {
            event.stopPropagation();
            if (!target) return;
            setFailed(false);
            void openInBrowser(target).then((response) => setFailed(!response.ok), () => setFailed(true));
          }}
        >
          Open in browser
        </button>
      </div>
      {failed && <span className="px-3 pt-2 text-xs text-red-700 dark:text-blocked">Could not open the browser.</span>}
      <CodeSource source={source} />
    </div>
  );
}
