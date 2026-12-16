import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { getWhatsNew, openInBrowser, type AppStatus, type WhatsNew as Notes } from "../api";
import { readStored, writeStored } from "../app/stored";
import { Markdown } from "../md/md";
import { openMarkdownLink } from "../md/md-inline";
import { Modal, primary } from "../modals/modal-ui";
import type { Rect } from "../reconciler/services";
import { useScale } from "../settings/preferences";
import { newer, parseNotes, type Highlight } from "./whats-new-notes";

// the highest version whose notes were shown
const SEEN = "trame:whatsNewSeen";
const RELEASES = "https://github.com/Andarius/trame/releases/tag/v";
// the dialog around a highlight's media: header, title, text, dots, changes, footer
const CHROME = 300;
const MEDIA_MIN = 300;
const WIDTH_MAX = 1600;

type Shown = { notes: Notes; seen: string | null };

let shown: Shown | null = null;
const listeners = new Set<() => void>();
const show = (next: Shown | null) => {
  shown = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

const readSeen = () => readStored<string | null>(SEEN, null, (v): v is string => typeof v === "string");
const markSeen = (version: string) => {
  const seen = readSeen();
  if (!seen || newer(version, seen)) writeStored(SEEN, version);
};

/** Shows the latest releases' notes, from the palette or Settings › About; none counts as new before one was seen. */
export const openWhatsNew = () => {
  const seen = readSeen();
  void getWhatsNew("0").then((notes) => notes.releases.length && show({ notes, seen: seen ?? notes.current }), () => {});
};

function close() {
  if (shown) markSeen(shown.notes.current);
  show(null);
}

/**
 * Pops once after an update with the releases since the last one shown; never in the demo,
 * and not on a fresh install (`fresh`: the board has no card), which only marks the version seen.
 */
export function WhatsNew({ status, fresh }: { status: AppStatus | null; fresh: boolean | null }) {
  const current = useSyncExternalStore(subscribe, () => shown);
  const version = status && !status.demo && fresh !== null ? status.version : undefined;
  useEffect(() => {
    if (!version) return;
    const seen = readSeen();
    if (seen ? !newer(version, seen) : fresh) {
      markSeen(version);
      return;
    }
    void getWhatsNew(seen ?? undefined).then((notes) => {
      if (notes.releases.length) show({ notes, seen });
      else markSeen(notes.current);
    }, () => {});
  }, [version]);
  return current && <Pages key={current.notes.releases.map((r) => r.version).join()} {...current} />;
}

function Slide({ highlight, index, count, go, height }: {
  highlight: Highlight;
  index: number;
  count: number;
  go: (step: number) => void;
  height: number;
}) {
  const arrow = "absolute flex h-7 w-7 items-center justify-center rounded-full border border-chipline bg-panel text-[14px] text-ink-soft hover:text-ink";
  return (
    <div className="relative flex flex-col">
      <button type="button" title="Open full size" onClick={() => void openInBrowser(highlight.src)}>
        <img src={highlight.src} alt={highlight.alt} className="w-full rounded-lg border border-line bg-well object-contain" style={{ height }} />
      </button>
      {count > 1 && (
        <>
          <button id="whats-new-prev" type="button" className={`${arrow} left-2`} style={{ top: height / 2 - 14 }} onClick={() => go(-1)}>‹</button>
          <button id="whats-new-next" type="button" className={`${arrow} right-2`} style={{ top: height / 2 - 14 }} onClick={() => go(1)}>›</button>
        </>
      )}
      <span className="mt-3 text-[14px] font-semibold text-ink">{highlight.title}</span>
      {highlight.text && <span className="mt-0.5 text-[12.5px] text-ink-soft">{highlight.text}</span>}
      {count > 1 && (
        <div className="mt-3 flex flex-row justify-center gap-1.5">
          {Array.from({ length: count }, (_, i) => (
            <span key={i} className={`h-[7px] w-[7px] rounded-full ${i === index ? "bg-copper" : "bg-chipline"}`} />
          ))}
        </div>
      )}
    </div>
  );
}

function Release({ version, body, slide, go, height }: {
  version: string;
  body: string;
  slide: number;
  go: (step: number) => void;
  height: number;
}) {
  const notes = useMemo(() => parseNotes(body), [body]);
  const [open, setOpen] = useState(false);
  const highlight = notes.highlights[slide];
  const list = notes.changes && <Markdown text={notes.changes} onLink={openMarkdownLink} />;
  if (!highlight) return list;
  return (
    <div className="flex flex-col gap-3">
      <Slide highlight={highlight} index={slide} count={notes.highlights.length} go={go} height={height} />
      {notes.count > 0 && (
        <div className="flex flex-col gap-2 rounded-lg border border-line px-3 py-2">
          <button id="whats-new-changes" type="button" className="text-left text-[12px] text-ink-soft hover:text-ink" onClick={() => setOpen(!open)}>
            {open ? "▾" : "▸"}  All {notes.count} changes in v{version}
          </button>
          {open && list}
        </div>
      )}
    </div>
  );
}

function Rail({ releases, fresh, page, pick }: { releases: Notes["releases"]; fresh: number; page: number; pick: (page: number) => void }) {
  const row = (release: Notes["releases"][number], index: number) => {
    const notes = parseNotes(release.body);
    const shots = notes.highlights.length;
    const meta = [shots && `${shots} highlight${shots > 1 ? "s" : ""}`, `${notes.count} changes`].filter(Boolean).join(" · ");
    return (
      <button key={release.version} id={`whats-new-v${release.version}`} type="button" onClick={() => pick(index)}
        className={`flex flex-col rounded-md px-2.5 py-1.5 text-left ${index === page ? "bg-active-row" : "hover:bg-hover"}`}>
        <span className={`flex flex-row items-center gap-1.5 text-[12.5px] ${index === page ? "font-semibold text-copper" : "text-ink-soft"}`}>
          {index < fresh && <span className="h-[6px] w-[6px] rounded-full bg-copper" />}
          v{release.version}
        </span>
        <span className="text-[11px] text-ink-muted">{meta}</span>
      </button>
    );
  };
  const heading = "px-2.5 pb-1 pt-2 text-[10px] font-medium tracking-[0.8px] text-ink-muted";
  return (
    <div className="flex w-[170px] shrink-0 flex-col gap-0.5">
      {fresh > 0 && <span className={heading}>NEW</span>}
      {releases.slice(0, fresh).map(row)}
      {fresh < releases.length && <span className={heading}>EARLIER</span>}
      {releases.slice(fresh).map((release, i) => row(release, fresh + i))}
    </div>
  );
}

// one release at a time, so only its GIFs are decoded
function Pages({ notes, seen }: Shown) {
  const [page, setPage] = useState(0);
  const [slide, setSlide] = useState(0);
  const [viewport, setViewport] = useState<Rect | null>(null);
  const scale = useScale();
  const { releases } = notes;
  const release = releases[page];
  const slides = useMemo(() => parseNotes(release.body).highlights.length, [release.body]);
  const several = releases.length > 1;
  // releases come newest first
  const fresh = releases.filter((r) => !seen || newer(r.version, seen)).length;
  const go = (step: number) => slides && setSlide((slide + step + slides) % slides);
  const pick = (next: number) => {
    if (next < 0 || next >= releases.length) return;
    setPage(next);
    setSlide(0);
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return false;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") go(event.key === "ArrowLeft" ? -1 : 1);
    else if (several && (event.key === "ArrowUp" || event.key === "ArrowDown")) pick(page + (event.key === "ArrowUp" ? -1 : 1));
    else return false;
    return true;
  };
  const header = (
    <>
      <span className="text-[15px] font-semibold text-ink">What's new</span>
      {several
        ? <span className="text-[11.5px] text-ink-muted">{fresh > 1 ? `${fresh} new versions` : `Trame v${notes.current}`}</span>
        : <span className="rounded-full border border-copper px-2 text-[11px] text-copper">v{release.version}</span>}
      <span className="flex-1" />
      {slides > 1 && <span className="text-[11.5px] text-ink-muted">{slide + 1} / {slides}</span>}
    </>
  );
  const footer = (
    <>
      <span className="min-w-0 flex-1 text-[10.5px] text-ink-muted">
        {[several && "↑ ↓ versions", slides > 1 && "← → highlights"].filter(Boolean).join(" · ")}
      </span>
      <button type="button" className="text-[11.5px] text-ink-soft hover:text-ink" onClick={() => void openInBrowser(`${RELEASES}${release.version}`)}>
        Full notes ↗
      </button>
      <button id="whats-new-close" type="button" className={`${primary} flex flex-row items-center gap-1.5`} onClick={close}>
        Got it<span className="text-[10.5px] opacity-70">⌘↵</span>
      </button>
    </>
  );
  // as large as the window allows, so a full-window capture stays readable
  const width = viewport ? Math.min(WIDTH_MAX, (viewport.width / scale) * 0.92) : several ? 860 : 680;
  const height = viewport ? Math.max(MEDIA_MIN, (viewport.height / scale) * 0.94 - CHROME) : MEDIA_MIN;
  const body = <Release key={release.version} version={release.version} body={release.body} slide={slide} go={go} height={height} />;
  return (
    <Modal id="whats-new" tall width={width} onViewport={(box) => setViewport((v) => (v?.width === box.width && v.height === box.height ? v : box))} onClose={close} onSubmit={close} onKey={onKey} header={header} footer={footer}>
      {several ? (
        <div className="flex flex-row gap-4">
          <Rail releases={releases} fresh={fresh} page={page} pick={pick} />
          <div className="flex min-w-0 flex-1 flex-col">{body}</div>
        </div>
      ) : body}
    </Modal>
  );
}
