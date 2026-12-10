// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/sessions/Drawer.tsx at v0.37.0 (licenses/trame-MIT.txt).
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { Copy, Maximize, Play, X } from "lucide-react";
import {
  addLog, type AgentKind, type BoardData, deleteSession, deleteSessionLink, ensureSpecsPage, getEvents, getPage, getPageEvents, getSessionLinks,
  openInBrowser, probeResume, type ResumeInfo, type ResumeMode, resumeCommand, resumeSession, saveSession, type Session, type SessionEvent,
  type SessionLink, type Status, updatePage,
} from "../api";
import type { AgentPresence } from "../agents/presence";
import { AgentsSummary, EventMeta, PresencePill } from "../agents/agent-line";
import { AgentHistory } from "../agents/AgentHistory";
import { summarizeAgents } from "../agents/agent-summary";
import { agentLabel, notLaunched, RESUME_DONE, RESUME_MODES, useResumeMode } from "../agents/resume-modes";
import { clientColor } from "../components/client-color";
import { PrChip, RepoLink } from "../md/chips";
import { Inline, openMarkdownLink } from "../md/md-inline";
import { SpecsEditor } from "../page/SpecsEditor";
import { CardFields as PluginCardFields } from "../plugins/slots";
import { EmptyState, EntityIcon, FIELD_LABEL, FieldRow, timeAgo } from "../plugins/web-api-controls";
import { Modal, Popover, Select } from "../plugins/web-api-overlays";
import { type MissingFolder, MissingFolderDialog } from "../term/MissingFolderDialog";
import { AgentIcon, appConfirm, IconButton, MenuRow, PresenceDot } from "../term/controls";
import { enumCodec, useLocalStorage } from "../term/preferences";
import { openTerminal, TermError } from "../term/term-api";
import { pageOptions } from "../ui/page-options";
import { TagChips, TagEditor } from "../ui/TagEditor";
import { useWide } from "../term/AgentTools";
import { useTopbar } from "./topbar-slot";

type Props = {
  id: string;
  board: BoardData;
  presence: AgentPresence;
  onClose: () => void;
  refresh: () => void;
  onRoute: (name: string) => void;
  onOpenTerminals: (id: string) => void;
  full?: boolean; // the card view: the full layout inside the main area, no overlay
  docked?: boolean; // the Terminals view's right column: narrower, specs inline
};

type JournalEntry = SessionEvent & { session_id?: string; session_title?: string | null };
type Transcript = { source: AgentKind; id: string };

const AGENT_CODEC = enumCodec<AgentKind>(["claude", "codex"]);
const AGENTS: { agent: AgentKind; label: string }[] = [
  { agent: "claude", label: "Claude Code" },
  { agent: "codex", label: "Codex" },
];
const rowLbl = "w-[88px] shrink-0 pt-[5px] text-[11px] text-ink-muted";
const rowVal =
  "w-full truncate rounded-md border border-transparent bg-transparent px-2 py-1 text-xs text-ink hover:bg-panel focus:border-chipline focus:bg-panel";
const TOP_BTN = "flex shrink-0 flex-row items-center gap-1 whitespace-nowrap rounded-md border border-line px-2.5 py-1 text-[11.5px] text-ink-muted hover:text-ink-soft";

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-row items-start gap-x-2">
      <span className={rowLbl}>{label}</span>
      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
    </div>
  );
}

async function requireSuccess(response: Response) {
  if (response.ok) return;
  const data = await response.json().catch(() => null);
  throw new Error(data?.error ?? `HTTP ${response.status}`);
}

function HistoryDialog({ transcript, title, live, onClose }: { transcript: Transcript; title: string; live: boolean; onClose: () => void }) {
  return (
    <Modal label="Session history" width={960} onClose={onClose}>
      <div className="flex h-[600px] max-h-full min-h-0 flex-col">
        <div className="flex shrink-0 flex-row items-center justify-between gap-3 border-b border-line px-1 pb-3">
          <span id="history-title" className="truncate text-sm font-medium">{title}</span>
          <IconButton tone="close" title="Close history" className="px-1.5 py-0.5" onClick={onClose}><X size={14} /></IconButton>
        </div>
        <AgentHistory {...transcript} live={live} className="min-h-0 flex-1" />
      </div>
    </Modal>
  );
}

// "add specs…" until the card has a spec page; then the page's inline editor
function SpecsSection({ session, onLinked, onOpenPage }: { session: Session; onLinked: () => void; onOpenPage: (id: string) => void }) {
  const [pageId, setPageId] = useState(session.specs_page_id);
  useEffect(() => setPageId(session.specs_page_id), [session.specs_page_id, session.id]);
  const add = () =>
    ensureSpecsPage(session.id).then((r) => {
      setPageId(r.page_id);
      onLinked();
    }).catch(() => {});
  return (
    <div className="flex shrink-0 flex-col gap-2">
      <span className={FIELD_LABEL}>SPECS</span>
      {pageId
        ? <SpecsEditor key={pageId} id={pageId} onOpenPage={onOpenPage} />
        : (
          <button type="button" id="create-card-spec" onClick={add}
            className="rounded-md border border-dashed border-chipline px-3 py-2 text-left text-[12.5px] text-ink-muted/70 hover:border-copper/60 hover:text-copper">
            ＋ add specs…
          </button>
        )}
    </div>
  );
}

export function Drawer(props: Props) {
  const session = props.board.sessions.find((card) => card.id === props.id);
  if (!session) {
    return (
      <div id={props.full ? "session-full" : "card-drawer"} className="flex h-full w-[400px] shrink-0 flex-row items-start gap-3 border-l border-line bg-sidebar p-4 text-ink">
        <span className="flex-1 text-xs text-ink-muted">This session is unavailable.</span>
        <button id="drawer-close" type="button" aria-label="Close session" onClick={props.onClose}><X size={14} /></button>
      </div>
    );
  }
  return <DrawerBody key={session.id} {...props} session={session} />;
}

function DrawerBody(
  { session, board, presence, onClose, refresh: onSaved, onRoute, onOpenTerminals, full = false, docked = false }: Props & { session: Session },
) {
  const embedded = full;
  const live = presence.live;
  const recent = presence.agents.filter((a) => !live.some((l) => l.a.session_id === a.session_id));
  const [title, setTitle] = useState(session.title);
  const [copied, setCopied] = useState<string | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const flashCopied = (msg: string) => {
    setCopied(msg);
    clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(null), 2500);
  };
  const [status, setStatus] = useState<Status>(session.status);
  const [client, setClient] = useState(session.client_id ?? "");
  const [pageId, setPageId] = useState(session.page_id ?? "");
  const [tags, setTags] = useState(session.tags ?? []);
  const [branch, setBranch] = useState(session.branch ?? "");
  const [nextStep, setNextStep] = useState(session.next_step ?? "");
  const [prUrl, setPrUrl] = useState(session.pr_url ?? "");
  const [prNew, setPrNew] = useState("");
  const [prOpen, setPrOpen] = useState(false);
  const [nsEditing, setNsEditing] = useState(false);
  // follow the board poll, so an agent's edits show up without reopening the card
  useEffect(() => setTitle(session.title), [session.title]);
  useEffect(() => setStatus(session.status), [session.status]);
  useEffect(() => setClient(session.client_id ?? ""), [session.client_id]);
  useEffect(() => setPageId(session.page_id ?? ""), [session.page_id]);
  useEffect(() => setTags(session.tags ?? []), [session.tags]);
  useEffect(() => setBranch(session.branch ?? ""), [session.branch]);
  useEffect(() => setPrUrl(session.pr_url ?? ""), [session.pr_url]);
  const syncNextStep = useEffectEvent((v: string) => {
    if (!nsEditing) setNextStep(v);
  });
  useEffect(() => syncNextStep(session.next_step ?? ""), [session.next_step]);
  const prLinks = prUrl.split("\n").map((s) => s.trim()).filter(Boolean);

  // the card's journal plus, through its spec page, the entries of sessions working on its todos
  const [events, setEvents] = useState<JournalEntry[]>([]);
  const loadJournal = () =>
    Promise.all([
      getEvents(session.id),
      session.specs_page_id ? getPageEvents(session.specs_page_id).catch(() => []) : Promise.resolve([]),
    ]).then(([own, linked]) => {
      if (!Array.isArray(own)) return;
      const others = (Array.isArray(linked) ? linked : []).filter((e) => e.session_id !== session.id);
      const next = [...own, ...others].sort((a, b) => b.at.localeCompare(a.at));
      setEvents((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    }).catch(() => {});
  const [links, setLinks] = useState<SessionLink[]>([]);
  useEffect(() => {
    getSessionLinks(session.id).then((l) => Array.isArray(l) && setLinks(l)).catch(() => {});
  }, [session.id]);
  const [log, setLog] = useState("");
  const [flash, setFlash] = useState(false);
  const flashTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [resumeMsg, setResumeMsg] = useState<string | null>(null);
  const [missing, setMissing] = useState<MissingFolder | null>(null);
  const [resumeInfo, setResumeInfo] = useState<ResumeInfo | null>(null);
  const [shownTranscript, setShownTranscript] = useState<Transcript | null>(null);
  const [resumeMenu, setResumeMenu] = useState(false);
  const [resumeMode, setResumeMode] = useResumeMode();
  const [openAgent, setOpenAgent] = useLocalStorage<AgentKind>("trame:openAgent", "claude", AGENT_CODEC);
  const resumeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  // probe on open so the button shows whether this session is resumable HERE vs on another device
  useEffect(() => {
    let current = true;
    setResumeInfo(null);
    probeResume(session.id).then((info) => {
      if (current) setResumeInfo(info);
    }).catch(() => {});
    return () => {
      current = false;
    };
  }, [session.id, session.repo_path, session.agent, session.claude_id]);

  // no `open` = plain resume of the card's own session (or copy its command when it can't run here)
  const doResume = async (mode: ResumeMode = resumeMode, open?: AgentKind) => {
    setResumeMenu(false);
    setResumeMode(mode);
    if (open) setOpenAgent(open);
    let msg: string;
    let failed = false;
    try {
      const r = mode === "embedded" ? await resumeCommand(session.id, open) : await resumeSession(session.id, mode, undefined, open);
      if (mode === "embedded" && r.ok && r.repo) {
        const termTitle = `${agentLabel(r.agent)} · ${session.title}`;
        try {
          await openTerminal({ cwd: r.repo, command: r.command, title: termTitle, card: session.id });
          r.launched = true;
          onOpenTerminals(session.id);
        } catch (e) {
          // the card's folder isn't here: the dialog explains and offers the ways forward
          if (!(e instanceof TermError && e.info.code === "missing_cwd")) throw e;
          const { asked, repo, suggested } = e.info;
          setMissing({ asked, repo, suggested, command: r.command, title: termTitle, prUrl: session.pr_url, origin: session.origin ?? null, card: session.id });
          setResumeMsg(null);
          return;
        }
      }
      msg = r.launched ? (r.fresh ? `${agentLabel(r.agent)} started — ${RESUME_DONE[mode]}` : RESUME_DONE[mode]) : await notLaunched(r);
    } catch (e) {
      failed = true;
      msg = e instanceof Error && e.message ? e.message : "failed";
    }
    setResumeMsg(msg);
    clearTimeout(resumeTimer.current);
    resumeTimer.current = setTimeout(() => setResumeMsg(null), failed ? 6000 : 2500);
  };

  useEffect(() => () => {
    clearTimeout(flashTimer.current);
    clearTimeout(resumeTimer.current);
    clearTimeout(copiedTimer.current);
  }, []);

  // only the changed fields: a stale snapshot never clobbers an agent's edit
  const commit = (over: Record<string, unknown>) =>
    saveSession({ card: session.id, no_event: true, branch: session.branch, ...over })
      .then(requireSuccess)
      .then(() => {
        onSaved();
        setFlash(true);
        clearTimeout(flashTimer.current);
        flashTimer.current = setTimeout(() => setFlash(false), 1500);
      })
      .catch(() => {});
  const commitIf = (changed: boolean, over: Record<string, unknown>) => changed ? commit(over) : Promise.resolve();

  const submitLog = () => {
    if (!log.trim()) return;
    addLog(session.id, log.trim()).then(() => {
      setLog("");
      void loadJournal();
      onSaved();
    });
  };

  const remove = async () => {
    if (await appConfirm(`Delete session "${session.title}"?`, "Delete")) {
      await deleteSession(session.id);
      onClose();
      onSaved();
    }
  };

  const handleKey = useEffectEvent((e: KeyboardEvent) => {
    if (shownTranscript || missing || e.defaultPrevented) return;
    if (e.key === "Escape") onClose();
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void commitIf(title !== session.title, { title }).then(onClose);
  });
  useEffect(() => {
    const h = (e: KeyboardEvent) => handleKey(e);
    addEventListener("keydown", h);
    return () => removeEventListener("keydown", h);
  }, []);

  const { wide, probe } = useWide(1000);
  useTopbar(embedded && (
    <>
      <button type="button" title={`Copy ${session.id}`} className={TOP_BTN}
        onClick={() => navigator.clipboard.writeText(session.id).then(() => flashCopied("copied"), () => flashCopied("clipboard blocked"))}>
        {copied ?? <><Copy size={11} className="shrink-0" />Copy session id</>}
      </button>
      <button type="button" className="shrink-0 whitespace-nowrap rounded-md border border-blocked/40 px-2.5 py-1 text-[11.5px] text-blocked hover:border-blocked"
        onClick={() => void remove()}>
        ✕ Delete session
      </button>
    </>
  ));
  const openFull = () => onRoute(`card:${session.id}`);
  const openPage = (id: string) => {
    onRoute(`page:${id}`);
    onClose();
  };

  const headerBar = (
    <div className="flex shrink-0 flex-row items-center gap-2 px-4 pb-1 pt-3.5"
      onDoubleClick={embedded ? undefined : openFull}>
      <span className={FIELD_LABEL}>SESSION</span>
      <span className="flex-1" />
      {session.repo_path && (
        <span className="truncate font-mono text-[10px] text-ink-muted/70" title={session.repo_path}>
          {session.repo_path.split("/").slice(-2).join("/")}
        </span>
      )}
      {!embedded && (
        <button type="button" id="drawer-expand" className="flex flex-row items-center rounded-md px-1.5 py-1 text-ink-muted hover:bg-panel hover:text-ink"
          title="open the session" onClick={openFull}>
          <Maximize size={14} />
        </button>
      )}
      <IconButton id="drawer-close" tone="close" className="rounded-md px-1.5 py-1 hover:bg-panel" title="close (esc)" aria-label="Close session" onClick={onClose}>
        <X size={14} />
      </IconButton>
    </div>
  );

  // a session has no icon of its own: its spec page's stands in
  const specIcon = board.pages.find((p) => p.id === session.specs_page_id)?.icon ?? null;
  const onCard = (a: { session_id: string; page_id: string | null }) =>
    a.session_id === session.id || (!!session.specs_page_id && a.page_id === session.specs_page_id);
  const cardAgents = live.filter(({ a }) => onCard(a));
  const active = cardAgents.length > 0;
  const { agent: transcriptSource, transcriptId } = resumeInfo ?? {};
  const historyButton = transcriptSource && transcriptId && (
    <button type="button" id="drawer-history" className="self-start rounded-md border border-line px-2.5 py-1 text-xs text-ink-muted hover:text-ink"
      onClick={() => setShownTranscript({ source: transcriptSource, id: transcriptId })}>
      Full history
    </button>
  );
  const historyDialog = shownTranscript && (
    <HistoryDialog transcript={shownTranscript} title={title} onClose={() => setShownTranscript(null)}
      live={cardAgents.some(({ a, state }) => a.session_id === session.id && a.harness === shownTranscript.source && state === "working")} />
  );
  const reloadJournal = useEffectEvent(() => void loadJournal());
  useEffect(() => reloadJournal(), [session.last_touched]);
  // linked sessions' entries don't touch this card, so poll the journal while an agent works on it
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => reloadJournal(), 5000);
    return () => clearInterval(t);
  }, [active, session.id]);

  const titleInput = (
    <div className="flex flex-row items-start gap-1.5">
      {specIcon && <EntityIcon icon={specIcon} className="mt-1" size={17} />}
      <textarea aria-label="Session title" id="drawer-title" style={{ height: 8 + 21 * Math.max(1, Math.ceil(title.length / (embedded ? 70 : docked ? 30 : 34))) }}
        className="min-w-0 flex-1 resize-none rounded-md border border-transparent bg-transparent px-1 py-0.5 text-[15px] font-semibold leading-snug text-ink hover:bg-panel/60 focus:border-chipline focus:bg-panel"
        value={title} onChange={(e) => setTitle(e.target.value)} onBlur={() => void commitIf(title !== session.title, { title })} />
    </div>
  );
  const workedBy = [...new Set([
    ...cardAgents.map(({ a }) => a.name).filter(Boolean),
    ...recent.filter(onCard).map((a) => a.name).filter(Boolean),
    ...events.map((e) => e.agent_name).filter(Boolean),
  ] as string[])];
  const agentSummaries = summarizeAgents(events, [
    ...cardAgents.map(({ a, state }) => ({ name: a.name, harness: a.harness, model: a.model, tokens: a.tokens, state })),
    ...recent.filter((a) => onCard(a) && !cardAgents.some((l) => l.a.session_id === a.session_id))
      .map((a) => ({ name: a.name, harness: a.harness, model: a.model, tokens: a.tokens, state: null })),
  ]);
  const agentChips = cardAgents.length > 0 && (
    <div className="flex flex-row flex-wrap gap-1.5">
      {cardAgents.map(({ a, state }) => (
        <span key={a.session_id} title={`${a.session_title} — ${state === "working" ? "working" : "needs you"}`}
          className="flex flex-row items-center gap-1.5 rounded-md border border-chipline/60 px-1.5 py-0.5 text-[11px] text-ink-muted">
          <AgentIcon a={a} />
          {a.name ?? a.harness}
          <PresenceDot state={state} />
        </span>
      ))}
    </div>
  );
  const titleField = (
    <div className="flex flex-col gap-1">
      {titleInput}
      {workedBy.length > 0 && (
        <div className="px-1 text-[11.5px] text-ink-faint">worked on by <span className="text-ink-muted">{workedBy.join(" · ")}</span></div>
      )}
      {agentChips && <div className="px-1">{agentChips}</div>}
    </div>
  );

  const statusDef = board.statuses.find((d) => d.key === status);
  const statusSelect = (
    <div role="group" aria-label="Status" className="flex flex-row"><div className="flex min-w-[130px] flex-col">
      <Select value={status} className="rounded-md px-2.5 py-1 text-xs font-medium"
        triggerStyle={statusDef ? { backgroundColor: `${statusDef.color}21`, color: statusDef.color } : undefined}
        options={board.statuses.map((d) => ({ value: d.key, label: d.label, dot: d.color }))}
        onChange={(v) => {
          setStatus(v as Status);
          void commit({ status: v });
        }} />
    </div></div>
  );

  const resumeBlock = session.repo_path && (() => {
    const resumable = resumeInfo?.local === true;
    const foreign = resumeInfo?.local === false && !!resumeInfo.homeNode; // transcript on another device
    const open = openAgent;
    // Claude Desktop can't pick up a CLI transcript, so there it starts on the card
    const resumes = (agent: AgentKind, mode = resumeMode) =>
      resumable && resumeInfo?.agent === agent && !(mode === "desktop" && agent === "claude");
    const activeMode = RESUME_MODES.find((m) => m.mode === resumeMode) ?? RESUME_MODES[0];
    const mainLabel = `${resumes(open) ? "Resume" : "Open in"} ${agentLabel(open)} · ${activeMode.label}`;
    const btn = "border-copper/40 bg-copper/[0.06] text-copper hover:border-copper/60 hover:bg-copper/10";
    const section = "px-2 pb-0.5 pt-1.5 text-[10px] font-medium uppercase tracking-wide text-ink-muted/70";
    return (
      <div className="flex shrink-0 flex-col">
        <div className="flex flex-row">
          <button type="button" id="drawer-resume"
            className={`flex min-w-0 flex-1 flex-row items-center justify-center gap-2 rounded-l-lg border border-r-0 py-2 text-[12px] font-medium ${btn}`}
            title={resumes(open)
              ? `Resume in ${session.repo_path} — ${activeMode.hint}`
              : `Start ${agentLabel(open)} in ${session.repo_path} with this card's context — ${activeMode.hint}${foreign ? ` (its transcript lives on ${resumeInfo?.homeNode})` : ""}`}
            onClick={() => void doResume(resumeMode, open)}>
            <Play size={10} fill="currentColor" className="shrink-0" />
            <span className="min-w-0 truncate">{resumeMsg ?? mainLabel}</span>
          </button>
          <button type="button" id="drawer-resume-menu" className={`flex flex-row items-center rounded-r-lg border px-2 text-[10px] ${btn}`}
            title="choose the agent and how to open it" aria-label="Open in agent" onClick={() => setResumeMenu((v) => !v)}>
            ▾
          </button>
        </div>
        {resumeMenu && (
          <Popover alignRight onClose={() => setResumeMenu(false)} className="min-w-[240px]">
            <div className={section}>Open in agent</div>
            {AGENTS.map(({ agent, label }) => (
              <MenuRow key={agent} id={`drawer-agent-${agent}`} className="items-start" onClick={() => void doResume(resumeMode, agent)}>
                <span className="pt-0.5"><AgentIcon a={{ harness: agent, icon: null }} /></span>
                <span className="flex flex-1 flex-col">
                  <span className="text-xs text-ink-soft">{label}</span>
                  <span className="text-[10px] text-ink-muted/70">{resumes(agent) ? "resumes this session" : "new session with this card's context"}</span>
                </span>
                {open === agent && <span className="pt-0.5 text-[10px] text-copper">✓</span>}
              </MenuRow>
            ))}
            {foreign && (
              <MenuRow id="drawer-copy-command" className="items-start" onClick={() => void doResume(resumeMode)}>
                <span className="pt-0.5 text-[12px]">⧉</span>
                <span className="flex flex-1 flex-col">
                  <span className="text-xs text-ink-soft">Copy resume command</span>
                  <span className="text-[10px] text-ink-muted/70">to resume on {resumeInfo?.homeNode}</span>
                </span>
              </MenuRow>
            )}
            <div className={section}>Open as</div>
            {RESUME_MODES.map((m) => {
              const unavailable = m.mode === "desktop" && resumeInfo?.desktop?.[open] === false;
              return (
                <MenuRow key={m.mode} id={`drawer-mode-${m.mode}`} className={`items-start ${unavailable ? "opacity-50" : ""}`} disabled={unavailable}
                  onClick={() => void doResume(m.mode, open)}>
                  <span className="flex flex-1 flex-col">
                    <span className="text-xs text-ink-soft">{m.label}</span>
                    <span className="text-[10px] text-ink-muted/70">{unavailable ? `${agentLabel(open)} desktop app not installed` : m.hint}</span>
                  </span>
                  {m.mode === resumeMode && <span className="pt-0.5 text-[10px] text-copper">✓</span>}
                </MenuRow>
              );
            })}
          </Popover>
        )}
        {missing && <MissingFolderDialog m={missing} onClose={() => setMissing(null)} onOpened={() => onOpenTerminals(session.id)} />}
      </div>
    );
  })();

  const projectOptions = [
    { value: "", label: "none" },
    ...board.projects.map((c) => ({ value: c.id, label: c.name, dot: clientColor(c.name, c.color), icon: c.icon })),
  ];
  const pickProject = (v: string) => {
    setClient(v);
    void commit({ client_id: v || null });
  };
  const projectSelect = <Select value={client} className={rowVal} options={projectOptions} onChange={pickProject} />;
  const project = board.projects.find((c) => c.id === client);
  const projectPill = project
    ? (
      <div className="flex flex-row"><div className="flex min-w-[130px] flex-col">
        <Select value={client} className="rounded-md px-2.5 py-1 text-xs font-medium"
          triggerStyle={{ backgroundColor: `${clientColor(project.name, project.color)}24`, color: clientColor(project.name, project.color) }}
          options={projectOptions} onChange={pickProject} />
      </div></div>
    )
    : projectSelect;
  const storyTags = board.stories.find((x) => x.id === pageId)?.tags;
  // the hidden spec page's tags are the card's too; the first edit moves them onto the card
  const [specTags, setSpecTags] = useState<string[]>([]);
  useEffect(() => {
    if (!session.specs_page_id) return setSpecTags([]);
    let live = true;
    getPage(session.specs_page_id).then((p) => live && setSpecTags(p.tags ?? [])).catch(() => {});
    return () => void (live = false);
  }, [session.specs_page_id]);
  const storyOptions = [
    { value: "", label: "none" },
    ...pageOptions(board.stories.filter((s) => s.status !== "archived" || s.id === pageId), board.pages ?? []),
  ];
  const pickStory = (v: string) => {
    setPageId(v);
    void commit({ page_id: v || null });
  };
  const sessionTags = (
    <div role="group" aria-label="Session tags" className="flex min-w-0 flex-col py-1">
      <TagEditor tags={[...new Set([...tags, ...specTags])]} onChange={(next) => {
        setTags(next);
        void commit({ tags: next });
        if (specTags.length && session.specs_page_id) {
          updatePage(session.specs_page_id, { tags: [] }).then(() => setSpecTags([])).catch(() => {});
        }
      }} />
    </div>
  );
  const storyRow = (
    <div className="flex min-w-0 flex-1 flex-row items-center gap-1.5">
      <div className="flex min-w-0 flex-1 flex-col"><Select value={pageId} className={rowVal} options={storyOptions} onChange={pickStory} /></div>
      <div className="shrink-0"><TagChips keys={storyTags} /></div>
    </div>
  );
  const storyPill = (
    <div className="flex min-w-0 flex-row items-center gap-1.5">
      <div className="flex min-w-[130px] max-w-full flex-col">
        <Select value={pageId} className="rounded-md bg-card px-2.5 py-1 text-xs font-medium" options={storyOptions} onChange={pickStory} />
      </div>
      <div className="shrink-0"><TagChips keys={storyTags} /></div>
    </div>
  );
  const branchInput = (
    <input id="drawer-branch" className={`${rowVal} font-mono text-[11px]`} value={branch} placeholder="none"
      onChange={(e) => setBranch(e.target.value)} onBlur={() => void commitIf(branch !== (session.branch ?? ""), { branch: branch || null })} />
  );
  const repoField = session.repo_path
    ? <RepoLink path={session.repo_path} prUrl={session.pr_url} />
    : <span className="text-[12px] text-ink-faint">none</span>;
  const touchedField = (
    <span className="text-[12px] text-ink-muted" title={new Date(session.last_touched).toLocaleString()}>{timeAgo(session.last_touched)}</span>
  );
  const prCollapsed = prLinks.length > 2 && !prOpen;
  const prField = (
    <div className="flex min-w-0 flex-col gap-1">
      {(prCollapsed ? prLinks.slice(0, 1) : prLinks).map((url) => (
        <div key={url} className="group flex min-w-0 flex-row items-center gap-1">
          <PrChip url={url} onClick={() => void openInBrowser(url)} />
          <IconButton tone="danger" className="shrink-0 px-1 text-[13px] opacity-0 group-hover:opacity-100" title="remove"
            onClick={() => {
              const next = prLinks.filter((u) => u !== url).join("\n");
              setPrUrl(next);
              void commit({ pr_url: next || null });
            }}>
            ✕
          </IconButton>
        </div>
      ))}
      {prLinks.length > 2 && (
        <button type="button" className="w-fit text-[11.5px] text-ink-muted hover:text-ink" onClick={() => setPrOpen(!prOpen)}>
          {prCollapsed ? `+${prLinks.length - 1} more ▾` : "show less ▴"}
        </button>
      )}
      <input className={rowVal} value={prNew} onChange={(e) => setPrNew(e.target.value)}
        placeholder={prLinks.length ? "add another PR / MR…" : "https://…"}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          const url = prNew.trim();
          if (!/^https?:\/\//.test(url)) return;
          const next = [...prLinks, url].join("\n");
          setPrUrl(next);
          setPrNew("");
          void commit({ pr_url: next });
        }} />
    </div>
  );

  const nextBanner = (
    <div className={`relative flex flex-row items-start gap-2.5 rounded-lg border px-3 py-2 ${nextStep ? "border-copper/30 border-l-[3px] bg-copper/[0.07]" : "border-dashed border-chipline/70"}`}>
      {/* upstream's 3px copper left border; GPUI borders take one colour */}
      {nextStep && <span className="absolute -left-[3px] -top-px -bottom-px w-[3px] rounded-l-lg bg-copper" />}
      <span className={`shrink-0 pt-[3px] font-mono text-[10px] font-semibold uppercase tracking-[0.14em] ${nextStep ? "text-copper" : "text-ink-muted"}`}>
        ▶ Next
      </span>
      {nsEditing
        ? (
          <textarea autoFocus aria-label="Next step" rows={Math.max(1, nextStep.split("\n").length)}
            className="min-w-0 flex-1 resize-none bg-transparent font-mono text-[12.5px] leading-snug text-ink placeholder:font-sans placeholder:text-ink-faint"
            value={nextStep} placeholder="what's the next move on resume?" onChange={(e) => setNextStep(e.target.value)}
            onBlur={() => {
              void commitIf(nextStep !== (session.next_step ?? ""), { next_step: nextStep || null });
              setNsEditing(false);
            }} />
        )
        : (
          <div id="drawer-next" className="min-w-0 flex-1 whitespace-pre-wrap font-mono text-[12.5px] leading-snug text-ink" title="click to edit" onClick={() => setNsEditing(true)}>
            {nextStep || <span className="font-sans text-ink-muted/70">what's the next move on resume?</span>}
          </div>
        )}
    </div>
  );

  const activityInput = (
    <input aria-label="Worklog entry" className="rounded-lg border border-chipline/70 bg-panel px-2.5 py-[7px] text-xs text-ink placeholder:text-ink-faint focus:border-copper/50"
      value={log} onChange={(e) => setLog(e.target.value)} onKeyDown={(e) => e.key === "Enter" && submitLog()} placeholder="Log what happened… ↵" />
  );

  const renderFeed = (dotRing: string) => (
    <div className={`ml-[3px] flex flex-col gap-3.5 pl-3.5 pt-1 ${events.length ? "border-l border-line" : ""}`}>
      {events.map((e) => (
        <div key={e.id} className="relative flex flex-col">
          <span className={`absolute -left-[18px] top-[4px] h-[7px] w-[7px] rounded-full border-2 bg-chipline ${dotRing}`} />
          {e.session_id && e.session_id !== session.id && e.session_title && (
            <div className="mb-0.5 truncate text-[10.5px] font-medium text-ink-muted">{e.session_title}</div>
          )}
          {e.kind === "presence"
            ? <PresencePill e={e} when={timeAgo(e.at)} />
            : (
              <>
                {e.summary && <Inline text={e.summary} className="text-ink-soft" size={12} onLink={openMarkdownLink} />}
                <EventMeta e={e} agent={e.agent ?? (e.kind === "log" || e.kind === "status" ? null : session.agent)} when={timeAgo(e.at)} />
              </>
            )}
        </div>
      ))}
      {events.length === 0 && <EmptyState>No entries yet</EmptyState>}
    </div>
  );

  // a todo on the card's own spec page already shows under SPECS
  const outside = links.filter((l) => l.page_id !== session.specs_page_id);
  const linkedRow = outside.length > 0 && (
    <div className="flex flex-col gap-1.5">
      <span className="text-[11px] text-ink-muted">Linked</span>
      <div className="flex flex-row flex-wrap gap-1.5">
        {outside.map((l) => (
          <span key={l.id} className="group flex max-w-full flex-row items-center gap-1.5 rounded-md border border-line bg-panel px-2 py-1 text-[11.5px]">
            <button type="button" className="flex min-w-0 flex-row items-center gap-1.5 text-left text-ink-soft hover:text-copper"
              title={`${l.page_title ?? "page"}${l.anchor ? ` — ${l.anchor}` : ""}`}
              onClick={() => l.page_id && openPage(l.page_id)}>
              <span className="text-[10px] text-ink-muted">▤</span>
              <span className="truncate">{(l.anchor || l.page_title || "").replace(/\*\*|`/g, "")}</span>
            </button>
            <IconButton tone="danger" title="unlink" className="shrink-0 px-0.5 text-[11px] opacity-0 group-hover:opacity-100"
              onClick={() => void deleteSessionLink(l.id).then(() => getSessionLinks(session.id).then((x) => Array.isArray(x) && setLinks(x)))}>
              ✕
            </IconButton>
          </span>
        ))}
      </div>
    </div>
  );

  const footerBar = (
    <div className="mt-auto flex shrink-0 flex-row items-center gap-2 border-t border-line bg-sidebar px-4 py-2.5">
      <button type="button" id="drawer-delete" className="text-[11px] text-ink-muted hover:text-blocked" onClick={() => void remove()}>
        Delete session
      </button>
      <span className="flex-1" />
      <span className={`text-[10.5px] text-active ${flash ? "opacity-100" : "opacity-0"}`}>✓ Saved</span>
      <span className="text-[10px] text-ink-muted/50">auto-saves · esc to close</span>
    </div>
  );

  if (embedded) {
    // label / value rows, two columns on a wide window (row-major order)
    const pairs: [string, ReactNode][][] = [
      [["Status", statusSelect], ["Branch", branchInput]],
      [["Project", projectPill], ["PR / MR", prField]],
      [["User story", storyPill], ["Repo", repoField]],
      [["Last touched", touchedField], ["Tags", sessionTags]],
    ];
    const body = (
      <div className="flex min-h-0 flex-1 flex-col bg-canvas">
        {probe}
        <div className={`flex min-h-0 flex-1 ${wide ? "flex-row" : "flex-col overflow-y-auto"}`}>
          <div className={`flex min-w-0 flex-col px-8 pb-6 pt-3 ${wide ? "min-h-0 flex-1 overflow-y-auto" : "shrink-0"}`}>
            <div className="mx-auto flex w-full max-w-[860px] flex-col gap-5">
              <div className="flex flex-col gap-3">
                {titleInput}
                <div className="flex flex-col">
                  {pairs.map(([left, right]) => (
                    <div key={left[0]} className={`flex ${wide ? "flex-row gap-x-10" : "flex-col"}`}>
                      {[left, right].map(([label, value]) => (
                        <div key={label} className="flex min-w-0 flex-1 flex-col"><FieldRow label={label}>{value}</FieldRow></div>
                      ))}
                    </div>
                  ))}
                  <PluginCardFields session={session} specId={session.specs_page_id} />
                  <FieldRow label="Agents"><AgentsSummary agents={agentSummaries} /></FieldRow>
                </div>
              </div>
              {linkedRow}
              <div className="flex max-w-[760px] flex-col">
                <SpecsSection session={session} onLinked={onSaved} onOpenPage={openPage} />
              </div>
            </div>
          </div>
          <div className={`flex shrink-0 flex-col bg-panel ${wide ? "min-h-0 w-[408px] border-l border-line" : "border-t border-line"}`}>
            <div className="flex shrink-0 flex-col gap-3 border-b border-line px-4 py-4">
              <span className={FIELD_LABEL}>JOURNAL</span>
              {resumeBlock}
              {historyButton}
              {nextBanner}
              {activityInput}
            </div>
            <div className={`flex flex-col px-4 py-4 ${wide ? "min-h-0 flex-1 overflow-y-auto" : "shrink-0"}`}>{renderFeed("border-panel")}</div>
          </div>
        </div>
        {historyDialog}
      </div>
    );
    return <div id="session-full" className="flex min-h-0 flex-1 flex-col text-ink">{body}</div>;
  }

  return (
    <div id="card-drawer" className={`flex h-full shrink-0 flex-col overflow-y-auto border-l border-line bg-sidebar text-ink ${docked ? "w-[340px]" : "w-[400px] shadow-2xl"}`}>
      {headerBar}
      <div className="flex shrink-0 flex-col gap-3 px-4 pb-4">
        {titleField}
        {sessionTags}
        {statusSelect}
        {resumeBlock}
        {historyButton}
      </div>
      <div className="flex shrink-0 flex-col gap-1 border-t border-line-soft px-4 py-3.5">
        <Row label="Project">{projectSelect}</Row>
        <Row label="User story">{storyRow}</Row>
        <Row label="Branch">{branchInput}</Row>
        <Row label="PR / MR">{prField}</Row>
        <div className="mt-2 flex flex-col">{nextBanner}</div>
      </div>
      {docked && (
        <div className="flex shrink-0 flex-col gap-2 border-t border-line-soft px-4 py-3.5">
          <SpecsSection session={session} onLinked={onSaved} onOpenPage={openPage} />
        </div>
      )}
      <div className="flex flex-1 flex-col gap-2.5 border-t border-line-soft px-4 py-3.5">
        <span className={FIELD_LABEL}>ACTIVITY</span>
        {activityInput}
        {renderFeed("border-sidebar")}
      </div>
      {footerBar}
      {historyDialog}
    </div>
  );
}
