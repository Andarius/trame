import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { getWhatsNew, openInBrowser, type AppStatus, type WhatsNew as Notes } from "../api";
import { readStored, writeStored } from "../app/stored";
import { Markdown } from "../md/md";
import { openMarkdownLink } from "../md/md-inline";
import { Modal } from "../modals/modal-ui";
import { splitNotes } from "./whats-new-notes";

const SEEN = "trame.whatsNewSeen";
const RELEASES = "https://github.com/Andarius/trame/releases/tag/v";

let notes: Notes | null = null;
const listeners = new Set<() => void>();
const show = (next: Notes | null) => {
  notes = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** Shows the latest releases' notes, from the palette or Settings › About. */
export const openWhatsNew = () => void getWhatsNew("0").then((n) => n.releases.length && show(n), () => {});

function close() {
  if (notes) writeStored(SEEN, notes.current);
  show(null);
}

function Release({ version, title, body }: Notes["releases"][number]) {
  const parts = useMemo(() => splitNotes(body), [body]);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-row items-baseline gap-2">
        <span className="rounded-md bg-copper/15 px-1.5 py-px font-mono text-[11px] text-copper">v{version}</span>
        <span className="min-w-0 flex-1 text-[14px] font-semibold text-ink">{title?.replace(/^v[\d.]+\s*[—-]\s*/, "") ?? ""}</span>
      </div>
      {parts.map((part, index) => part.kind === "image" ? (
        <button key={index} type="button" title="Open full size" className="flex w-full flex-col gap-1 text-left" onClick={() => void openInBrowser(part.src)}>
          <img src={part.src} alt={part.alt} className="w-full rounded-lg border border-line" />
          {part.alt && <span className="text-[11px] text-ink-muted">{part.alt}</span>}
        </button>
      ) : (
        <Markdown key={index} text={part.text} onLink={openMarkdownLink} />
      ))}
    </div>
  );
}

/** Pops once after an update with the notes of every release since the last one shown; never in the demo. */
export function WhatsNew({ status }: { status: AppStatus | null }) {
  const current = useSyncExternalStore(subscribe, () => notes);
  const ready = !!status?.version && !status.demo;
  useEffect(() => {
    if (!ready) return;
    const seen = readStored<string | null>(SEEN, null, (v): v is string => typeof v === "string");
    if (seen === status.version) return;
    void getWhatsNew(seen ?? undefined).then((n) => {
      if (n.releases.length) show(n);
      else writeStored(SEEN, n.current);
    }, () => {});
  }, [ready, status?.version]);
  return current && <Pages key={current.releases.map((r) => r.version).join()} notes={current} />;
}

// one release at a time, so only its GIFs are decoded
function Pages({ notes }: { notes: Notes }) {
  const [page, setPage] = useState(0);
  const release = notes.releases[page];
  const count = notes.releases.length;
  const nav = "rounded-md border border-line px-2 py-1 text-[11.5px] text-ink-soft hover:bg-hover disabled:opacity-40";
  return (
    <Modal id="whats-new" width={720} onClose={close}>
      <div className="flex flex-row items-center gap-2">
        <span className="text-[16px] font-semibold text-ink">What's new</span>
        <span className="text-[11.5px] text-ink-muted">Trame v{notes.current}</span>
        <span className="flex-1" />
        {count > 1 && (
          <>
            <button id="whats-new-newer" type="button" className={nav} disabled={page === 0} onClick={() => setPage(page - 1)}>‹ Newer</button>
            <span className="text-[11px] text-ink-muted">{page + 1} / {count}</span>
            <button id="whats-new-older" type="button" className={nav} disabled={page === count - 1} onClick={() => setPage(page + 1)}>Older ›</button>
          </>
        )}
        <button id="whats-new-close" type="button" onClick={close}
          className="rounded-md bg-copper px-3 py-1.5 text-xs font-medium text-copper-ink hover:brightness-110">
          Got it
        </button>
      </div>
      <Release key={release.version} {...release} />
      <div className="flex flex-row border-t border-line pt-3">
        <button type="button" className="text-[11.5px] text-ink-muted underline decoration-chipline underline-offset-2 hover:text-ink-soft"
          onClick={() => void openInBrowser(`${RELEASES}${release.version}`)}>
          Full notes on GitHub
        </button>
      </div>
    </Modal>
  );
}
