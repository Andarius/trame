import { useEffect, useRef, useState } from "react";
import { ArtifactIcon, LinkIcon, MaximizeIcon, TrashIcon } from "../ui/icons";
import { appConfirm, Button, EmptyState, IconButton, MenuRow, Popover, POPOVER_FRAME, SECTION_LABEL, timeAgo } from "../ui/ui";
import {
  type AllowHost,
  answer,
  type Artifact,
  artifactLink,
  deleteArtifact,
  getArtifact,
  isAsk,
  reloadArtifacts,
  restoreVersion,
  useArtifacts,
} from "./artifacts-api";

const ROW = "group flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left";

async function remove(id: string, title: string, onGone: () => void) {
  if (!await appConfirm(`Delete “${title}” and all its versions?`)) return;
  await deleteArtifact(id);
  onGone();
  reloadArtifacts();
}

// The Artifacts view's column: every artifact, newest change first, with a search box.
// `selected` is the viewer's artifact (null shows the newest).
export function ArtifactsColumn({ selected, onSelect }: { selected: string | null; onSelect: (id: string | null) => void }) {
  const { artifacts, loaded } = useArtifacts();
  const [q, setQ] = useState("");
  const needle = q.trim().toLowerCase();
  const shown = needle
    ? artifacts.filter((a) => `${a.title} ${a.project ?? ""}`.toLowerCase().includes(needle))
    : artifacts;
  const current = selected ?? artifacts[0]?.id ?? null;
  return (
    <nav aria-label="Artifacts" className="flex flex-col gap-2">
      <div className={`flex items-center gap-1 px-2 ${SECTION_LABEL}`}>
        ARTIFACTS{artifacts.length > 0 && <span>· {artifacts.length}</span>}
      </div>
      {artifacts.length > 0 && (
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search artifacts"
          aria-label="Search artifacts"
          className="mx-1 rounded-md border border-chipline bg-transparent px-2 py-1 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-copper/60"
        />
      )}
      <ul className="flex flex-col gap-0.5">
        {shown.map((a) => (
          <li key={a.id}>
            <div
              role="button"
              tabIndex={0}
              aria-current={a.id === current ? "page" : undefined}
              onClick={() => onSelect(a.id)}
              onKeyDown={(e) => e.key === "Enter" && onSelect(a.id)}
              className={`${ROW} ${a.id === current ? "bg-active-row text-ink" : "text-ink-soft hover:bg-hover hover:text-ink"}`}
            >
              <span className="mt-0.5 shrink-0 text-ink-muted"><ArtifactIcon size={14} /></span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-[12.5px] font-medium">{a.title}</span>
                <span className="truncate text-[11px] text-ink-muted">
                  {[a.project, a.version ? `v${a.version}` : null, timeAgo(a.updated_at)].filter(Boolean).join(" · ")}
                </span>
              </span>
              <IconButton
                tone="danger"
                aria-label={`Delete ${a.title}`}
                title="Delete"
                className="invisible p-0.5 group-hover:visible"
                onClick={(e) => {
                  e.stopPropagation();
                  void remove(a.id, a.title, () => a.id === selected && onSelect(null));
                }}
              >
                <TrashIcon size={12} />
              </IconButton>
            </div>
          </li>
        ))}
      </ul>
      {loaded && artifacts.length === 0 && <EmptyState className="px-2">No artifacts yet</EmptyState>}
      {needle && shown.length === 0 && artifacts.length > 0 && <EmptyState className="px-2">No match</EmptyState>}
    </nav>
  );
}

// The selected artifact filling the main pane: its header (versions, restore, link, delete) over the app.
export function ArtifactsPane({ sel, onSelect, onFullScreen }: {
  sel: string | null;
  onSelect: (id: string | null) => void;
  onFullScreen: () => void;
}) {
  const { artifacts, loaded } = useArtifacts();
  const id = sel ?? artifacts[0]?.id ?? null;
  const listed = artifacts.find((a) => a.id === id);
  const [artifact, setArtifact] = useState<Artifact | null>(null);
  const [missing, setMissing] = useState(false);
  const [picked, setPicked] = useState<number | null>(null); // an older version; null follows the latest
  const [menu, setMenu] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // hosts the artifact wants to call, waiting for Allow or Deny (first one shown)
  const [asking, setAsking] = useState<{ host: string; done: (ok: boolean | null) => void }[]>([]);
  const pending = useRef(asking);
  pending.current = asking;
  const frame = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    setPicked(null);
    setMissing(false);
  }, [id]);
  // the list's last change says when to refetch the versions (a new one published, a restore)
  useEffect(() => {
    if (!id) return setArtifact(null);
    let live = true;
    getArtifact(id).then((a) => live && setArtifact(a), () => live && (setArtifact(null), setMissing(true)));
    return () => void (live = false);
  }, [id, listed?.updated_at]);
  // storage and fetch calls from the frame: only that frame's window is answered
  useEffect(() => {
    if (!id) return;
    const allow: AllowHost = (host) =>
      new Promise((resolve) =>
        setAsking((q) => [...q, {
          host,
          done: (ok) => {
            setAsking((rest) => rest.filter((a) => a.host !== host));
            resolve(ok);
          },
        }])
      );
    const onMessage = (e: MessageEvent) => {
      const win = frame.current?.contentWindow;
      if (!win || e.source !== win || !isAsk(e.data)) return;
      const ask = e.data;
      answer(id, ask, allow).then(
        (value) => win.postMessage({ trame: "reply", id: ask.id, value }, "*"),
        (err: Error) => win.postMessage({ trame: "reply", id: ask.id, error: err.message }, "*"),
      );
    };
    addEventListener("message", onMessage);
    return () => {
      removeEventListener("message", onMessage);
      for (const a of pending.current) a.done(null);
    };
  }, [id]);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 2500);
    return () => clearTimeout(t);
  }, [notice]);

  if (!id) {
    return loaded
      ? (
        <div className="grid flex-1 place-items-center p-10">
          <div className="max-w-md text-center text-[13px] text-ink-muted">
            <div className="mb-3 flex justify-center text-ink-faint"><ArtifactIcon size={28} /></div>
            <p className="mb-1 font-medium text-ink-soft">No artifacts yet</p>
            <p>
              Agents publish interactive HTML apps here with <code>trame_artifact</code> or <code>tramecli artifact</code>. Every
              version is kept.
            </p>
          </div>
        </div>
      )
      : null;
  }
  if (missing) return <EmptyState page>This artifact was deleted or is not on this machine.</EmptyState>;
  const latest = artifact?.version ?? listed?.version ?? null;
  const shown = picked ?? latest;
  const at = artifact?.versions.find((v) => v.version === shown);
  const title = artifact?.title ?? listed?.title ?? "";
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex items-center gap-2 border-b border-line px-4 py-2">
        <span className="text-ink-muted"><ArtifactIcon size={15} /></span>
        <h1 className="min-w-0 truncate text-[14px] font-semibold text-ink">{title}</h1>
        {artifact?.project && <span className="shrink-0 text-[12px] text-ink-muted">{artifact.project}</span>}
        <span className="flex-1" />
        {notice && <span role="status" className="text-[11.5px] text-ink-muted">{notice}</span>}
        {shown !== null && (
          <span className="relative">
            <Button size="sm" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((m) => !m)}>
              v{shown}
              {at && <span className="text-ink-muted">· {timeAgo(at.created_at)}</span>}
              <span aria-hidden="true">▾</span>
            </Button>
            {menu && artifact && (
              <Popover onClose={() => setMenu(false)} portal className={`${POPOVER_FRAME} z-50 w-64 p-1`}>
                <div role="menu" aria-label="Versions" className="flex max-h-80 flex-col overflow-auto">
                  {artifact.versions.map((v) => (
                    <MenuRow
                      key={v.version}
                      role="menuitemradio"
                      aria-checked={v.version === shown}
                      active={v.version === shown}
                      onClick={() => {
                        setPicked(v.version === latest ? null : v.version);
                        setMenu(false);
                      }}
                    >
                      <span className="w-7 shrink-0 font-medium">v{v.version}</span>
                      <span className="min-w-0 flex-1 truncate text-ink-muted">{v.note || (v.version === latest ? "latest" : "")}</span>
                      <span className="shrink-0 text-[11px] text-ink-faint">{timeAgo(v.created_at)}</span>
                    </MenuRow>
                  ))}
                </div>
              </Popover>
            )}
          </span>
        )}
        {picked !== null && (
          <Button
            size="sm"
            variant="primary"
            onClick={() =>
              void restoreVersion(id, picked).then((r) => {
                setPicked(null);
                setNotice(`Restored as v${r.version}`);
                reloadArtifacts();
              }, (e: Error) => setNotice(e.message))}
          >
            Restore this version
          </Button>
        )}
        <IconButton
          tone="close"
          className="p-1"
          title="Copy link"
          aria-label="Copy link"
          onClick={() => void navigator.clipboard.writeText(artifactLink(id)).then(() => setNotice("Link copied"))}
        >
          <LinkIcon />
        </IconButton>
        <IconButton tone="close" className="p-1" title="Full screen" aria-label="Full screen" onClick={onFullScreen}>
          <MaximizeIcon size={14} />
        </IconButton>
        <IconButton
          tone="danger"
          className="p-1"
          title="Delete"
          aria-label="Delete artifact"
          onClick={() => void remove(id, title, () => onSelect(null))}
        >
          <TrashIcon />
        </IconButton>
      </header>
      {asking[0] && (
        <div role="alert" className="flex items-center gap-3 border-b border-line bg-panel px-4 py-2 text-[12.5px] text-ink-soft">
          <span className="min-w-0 flex-1">
            This artifact wants to call <b className="text-ink">{asking[0].host}</b> through Trame. Allow it for artifacts?
          </span>
          <Button size="sm" onClick={() => asking[0].done(false)}>Deny</Button>
          <Button size="sm" variant="primary" onClick={() => asking[0].done(true)}>Allow</Button>
        </div>
      )}
      {shown !== null && (
        <iframe
          ref={frame}
          key={`${id}:${shown}`}
          title={title}
          src={`/artifact/${id}${picked !== null ? `?v=${picked}` : ""}`}
          sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads"
          className="min-h-0 w-full flex-1 border-0 bg-white"
        />
      )}
    </div>
  );
}
