import { AgentRunCard, ClaudeAccountsCard, RelayCard } from "../agents/AgentViewSettings";
import { downloadConfig, formatImportSummary, importConfig, readJsonFile, reloadBots } from "../agents/bot-api";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  type AgentPresenceSettings,
  completePath,
  getPlugins,
  getSettings,
  restartApp,
  openInBrowser,
  type PluginManifest,
  type Settings as SettingsData,
  syncNow,
  testHub,
  type UpdateInfo,
  updateLabel,
} from "../api";
import { PresencePreview } from "../agents/PresencePreview";
import { applyScale, getScale, SCALES } from "../ui/scale";
import { KeyBindingsSettings } from "../term/KeyBindingsSettings";
import { KeymapSettings } from "./KeymapSettings";
import { ACTIONS } from "./keymap";
import { useSelectionBubble } from "../term/selection-bubble";
import { FOLD_OLDER, type FoldOlder, useFoldOlder } from "../term/fold-older";
import { getPreviewSize, PREVIEW_SIZES, type PreviewSize, setPreviewSize } from "../term/preview-size";
import { applyTheme, getTheme, type Theme } from "../ui/theme";
import { pill, seg } from "../modals/modal-ui";
import { IconButton, SECTION_LABEL } from "../ui/ui";
import { AgentViewIcon, ArtifactIcon, EmbedIcon, FolderIcon, InfoIcon, KeyboardIcon, MoonIcon, SlidersIcon, SyncIcon, TerminalIcon } from "../ui/icons";
import { dataUriToIcon } from "../udb/cells";
import { DemoLauncher, useDemoAvailable } from "./Demo";
import { PluginList, PluginPage, Toggle } from "../plugins/PluginsPage";
import { RebuildProgress } from "./UpdateBanner";
import { Card, ChipToggle, Row, SETTINGS_SAVED, SettingsPage, Stepper, track, useSave, useSaved } from "./settings-ui";

// One list entry with optional directory autocomplete: typing fetches sub-dir suggestions
// (debounced), ↑/↓ to move, Enter/Tab to accept, Esc to dismiss, click to pick. Leaving it commits the list.
function PathRow(
  { value, placeholder, autoFocus, suggest, onChange, onCommit, onRemove }: {
    value: string;
    placeholder: string;
    autoFocus: boolean;
    suggest: boolean;
    onChange: (v: string) => void;
    onCommit: () => void;
    onRemove: () => void;
  },
) {
  const [sugg, setSugg] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const blurTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => {
    clearTimeout(timer.current);
    clearTimeout(blurTimer.current);
  }, []);

  const fetchSugg = (v: string) => {
    if (!suggest) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      completePath(v).then((dirs) => {
        const d = dirs.filter((x) => x !== v); // hide a lone suggestion equal to the input
        setSugg(d);
        setHi(0);
        setOpen(d.length > 0);
      });
    }, 120);
  };
  const accept = (d: string) => {
    onChange(d);
    setOpen(false);
    fetchSugg(`${d}/`); // offer the chosen folder's children next
  };

  return (
    <div className="flex items-center gap-1.5">
      <div className="relative w-full">
        <input
          className={`${pill} w-full`}
          value={value}
          autoFocus={autoFocus}
          placeholder={placeholder}
          spellCheck={false}
          onChange={(e) => {
            onChange(e.target.value);
            fetchSugg(e.target.value);
          }}
          onFocus={() => value && fetchSugg(value)}
          onBlur={() => {
            blurTimer.current = setTimeout(() => setOpen(false), 120);
            onCommit();
          }}
          onKeyDown={(e) => {
            if (!open || sugg.length === 0) {
              if (e.key === "Enter") e.currentTarget.blur();
              return;
            }
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setHi((h) => (h + 1) % sugg.length);
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setHi((h) => (h - 1 + sugg.length) % sugg.length);
            } else if (e.key === "Enter" || e.key === "Tab") {
              if (sugg[hi]) {
                e.preventDefault();
                accept(sugg[hi]);
              }
            } else if (e.key === "Escape") {
              e.preventDefault();
              setOpen(false);
            }
          }}
        />
        {open && sugg.length > 0 && (
          <div className="absolute left-0 top-full z-20 mt-1 max-h-52 w-full overflow-y-auto rounded-md border border-chipline bg-panel shadow-lg">
            {sugg.map((d, k) => (
              <button type="button"
                key={d}
                className={`block w-full truncate px-2 py-1 text-left font-mono text-[11px] ${
                  k === hi ? "bg-sidebar text-ink" : "text-ink-soft"
                }`}
                // mousedown (not click) fires before the input's blur closes the list
                onMouseDown={(e) => {
                  e.preventDefault();
                  accept(d);
                }}
                onMouseEnter={() => setHi(k)}
              >
                {d}
              </button>
            ))}
          </div>
        )}
      </div>
      <IconButton tone="danger" className="px-1"
        title="remove"
        onClick={onRemove}
      >
        ✕
      </IconButton>
    </div>
  );
}

// a list of folders or hosts, saved (blank entries dropped) when an entry is left or removed
function PathList(
  { saved, placeholder, addLabel, suggest = true, onCommit }: {
    saved: string[];
    placeholder: string;
    addLabel: string;
    suggest?: boolean;
    onCommit: (items: string[]) => void;
  },
) {
  const [items, setItems] = useState(saved.length ? saved : [""]);
  const last = useRef(JSON.stringify(saved));
  const commit = (next: string[]) => {
    const clean = next.map((p) => p.trim()).filter(Boolean);
    const key = JSON.stringify(clean);
    if (key === last.current) return;
    last.current = key;
    onCommit(clean);
  };
  return (
    <div className="flex flex-col gap-1.5">
      {items.map((p, i) => (
        <PathRow
          key={i}
          value={p}
          placeholder={placeholder}
          suggest={suggest}
          autoFocus={i === items.length - 1 && p === "" && items.length > 1}
          onChange={(v) => setItems(items.map((x, j) => j === i ? v : x))}
          onCommit={() => commit(items)}
          onRemove={() => {
            const next = items.filter((_, j) => j !== i);
            setItems(next.length ? next : [""]);
            commit(next);
          }}
        />
      ))}
      <button type="button"
        className="w-fit rounded-md px-1 py-0.5 text-[11.5px] text-ink-muted hover:text-ink-soft"
        onClick={() => setItems([...items, ""])}
      >
        {addLabel}
      </button>
    </div>
  );
}

// Settings' pages; a plugin's own page is `plugin:<id>`, listed under Plugins
type Page = "appearance" | "terminals" | "agents" | "keymap" | "hub" | "explore" | "embeds" | "artifacts" | "plugins" | "about";
const PAGES: { id: Page; label: string; icon: ReactNode }[] = [
  { id: "appearance", label: "Appearance", icon: <MoonIcon /> },
  { id: "terminals", label: "Terminals", icon: <TerminalIcon /> },
  { id: "agents", label: "Agents", icon: <AgentViewIcon /> },
  { id: "keymap", label: "Keymap", icon: <KeyboardIcon /> },
  { id: "hub", label: "Sync hub", icon: <SyncIcon /> },
  { id: "explore", label: "Explore folders", icon: <FolderIcon /> },
  { id: "embeds", label: "Embeds", icon: <EmbedIcon /> },
  { id: "artifacts", label: "Artifacts", icon: <ArtifactIcon /> },
  { id: "plugins", label: "Manage plugins", icon: <SlidersIcon /> },
  { id: "about", label: "About Trame", icon: <InfoIcon /> },
];
const pageLabel = (id: string) => PAGES.find((p) => p.id === id)?.label ?? id;
// the pages before the regrouping, still in older links
const RENAMED: Record<string, Page> = { general: "appearance", presence: "agents", agentview: "agents" };
export const DEFAULT_SETTINGS_PAGE: string = "appearance";
export const settingsSection = (s: string | null): string => {
  const id = s && (RENAMED[s] ?? s);
  return id && (PAGES.some((p) => p.id === id) || id.startsWith("plugin:")) ? id : DEFAULT_SETTINGS_PAGE;
};

// every setting, for its row and for search
type Def = { page: Page; label: string; help?: string; words?: string };
const S = {
  theme: { page: "appearance", label: "Theme", words: "dark light system" },
  scale: { page: "appearance", label: "Interface scale", help: "Text and controls everywhere in Trame.", words: "zoom size" },
  name: {
    page: "appearance",
    label: "Your name",
    help: "The author of comments you write. Empty falls back to this machine's node id.",
    words: "author",
  },
  avatar: { page: "appearance", label: "Avatar", help: "Shown next to your comments.", words: "picture image photo" },
  termLimit: {
    page: "terminals",
    label: "Awake shells at most",
    help: "Suspended tabs don't count. One more awake shell is refused; each keeps up to 1 MB of scrollback. 8–256.",
    words: "terminal limit maximum",
  },
  preview: { page: "terminals", label: "Image preview", help: "Hover an image path in a shell; click for full size." },
  bubble: { page: "terminals", label: "Copy / Reply bubble", help: "Shows over text you select in a shell.", words: "selection" },
  shellKeys: {
    page: "terminals",
    label: "Keys sent to the shell",
    help: "Typed as other input, like Konsole: ^U is Ctrl+U, \\e is Escape.",
    words: "key bindings konsole",
  },
  runIn: { page: "agents", label: "Run each agent in", words: "agent view beta terminal" },
  accounts: { page: "agents", label: "Claude accounts", words: "login email color" },
  marker: { page: "agents", label: "Status marker", help: "How a todo shows an agent working on it.", words: "presence checkbox rail" },
  activity: { page: "agents", label: "Activity line", help: "Under the todo: what the agent is doing.", words: "presence" },
  rowStyle: { page: "agents", label: "Row", help: "How the todo's row moves while an agent works.", words: "presence tint timer animation" },
  liveStale: {
    page: "agents",
    label: "Live, then stale",
    help: "Minutes since an agent was last seen before it shows as live, then as stale.",
    words: "presence",
  },
  foldOlder: {
    page: "agents",
    label: "Fold idle agents after",
    help: "In the sidebar, agents idle longer than this fold into one row at the bottom of their project.",
    words: "older hide collapse sidebar stale",
  },
  relay: { page: "agents", label: "Manage the relay with Trame", words: "agent relay" },
  hub: { page: "hub", label: "Hub address", help: "The hub's API URL.", words: "sync url" },
  hubToken: { page: "hub", label: "Device token", help: "Minted on the hub for this machine.", words: "sync" },
  reports: { page: "explore", label: "Report folders", words: "explore html scan" },
  ignore: { page: "explore", label: "Ignore", words: "explore exclude skip" },
  embedHosts: { page: "embeds", label: "Allowed hosts", words: "iframe embed" },
  artifactHosts: { page: "artifacts", label: "Allowed hosts", words: "artifact fetch http api network" },
  version: { page: "about", label: "Version", words: "update release" },
  config: {
    page: "about",
    label: "Configuration backup",
    help: "Export or import settings, board rules, and bots (with avatars and workspaces). Secrets stay in ~/.config/trame/secrets.json.",
    words: "export import backup json settings rules bots",
  },
  diagnostics: { page: "about", label: "Diagnostics", help: "Memory, CPU, traffic and database figures.", words: "memory cpu" },
  demo: { page: "about", label: "Demo workspace", help: "Sample projects, pages and databases, apart from your data." },
} satisfies Record<string, Def>;
type Key = keyof typeof S;

type Hit = { page: string; id?: string; label: string; where: string; keymap?: string };
const search = (query: string, plugins: PluginManifest[]): Hit[] => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const has = (text: string) => words.every((w) => text.toLowerCase().includes(w));
  return [
    ...(Object.entries(S) as [Key, Def][])
      .filter(([, d]) => has(`${d.label} ${d.help ?? ""} ${d.words ?? ""} ${pageLabel(d.page)}`))
      .map(([id, d]) => ({ page: d.page, id, label: d.label, where: pageLabel(d.page) })),
    ...ACTIONS.filter((a) => has(`${a.label} shortcut key`))
      .map((a) => ({ page: "keymap", label: a.label, where: "Keymap", keymap: a.label })),
    ...plugins.filter((p) => has(`${p.label} ${p.description ?? ""} plugin`))
      .map((p) => ({ page: `plugin:${p.id}`, label: p.label, where: "Plugins" })),
  ];
};

// a search hit to show: its setting's row, or the keymap filtered to its action
const FIND = "trame:settings-find";
type Find = { id?: string; keymap?: string };

// the Settings view's sidebar column: search, its pages in groups, each plugin under Plugins, About last
export function SettingsNav(
  { section, onSection, focusSearch, version }: {
    section: string;
    onSection: (s: string) => void;
    focusSearch: number; // focuses the search box when it changes (Ctrl+,)
    version?: string;
  },
) {
  const [plugins, setPlugins] = useState<PluginManifest[]>([]);
  const [data, setData] = useState<SettingsData | null>(null);
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  // refetched per page and after a save, so counts and plugin dots follow
  useEffect(() => {
    const load = () => {
      getPlugins().then(setPlugins).catch(() => {});
      getSettings().then(setData).catch(() => {});
    };
    load();
    addEventListener(SETTINGS_SAVED, load);
    return () => removeEventListener(SETTINGS_SAVED, load);
  }, [section]);
  useEffect(() => {
    if (focusSearch) input.current?.focus();
  }, [focusSearch]);
  const count: Partial<Record<Page, string>> = data
    ? {
      hub: data.hubSource ? "on" : "off",
      explore: data.paths.length ? String(data.paths.length) : "",
      embeds: data.embedHosts?.length ? String(data.embedHosts.length) : "",
      artifacts: data.artifactHosts?.length ? String(data.artifactHosts.length) : "",
    }
    : {};
  const row = (id: string, text: ReactNode, icon: ReactNode, aside?: ReactNode) => (
    <button
      type="button"
      key={id}
      aria-current={section === id ? "page" : undefined}
      onClick={() => onSection(id)}
      className={`flex items-center gap-2.5 rounded-md py-[6px] pl-2 pr-2 text-left text-[13px] ${
        section === id ? "bg-active-row font-medium text-ink" : "text-ink-muted hover:text-ink-soft"
      }`}
    >
      <span className="flex w-4 shrink-0 justify-center">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{text}</span>
      {aside}
    </button>
  );
  const page = (id: Page) => {
    const p = PAGES.find((x) => x.id === id)!;
    return row(p.id, p.label, p.icon, count[id] && <span className="text-[11px] tabular-nums text-ink-faint">{count[id]}</span>);
  };
  const group = (title: string) => <div className={`px-2 pb-1 pt-3 ${SECTION_LABEL}`}>{title}</div>;
  const hits = query.trim() ? search(query, plugins) : null;
  const go = (h: Hit) => {
    onSection(h.page);
    setQuery("");
    // after the page renders: its row, or the keymap filtered
    setTimeout(() => dispatchEvent(new CustomEvent<Find>(FIND, { detail: { id: h.id, keymap: h.keymap } })), 0);
  };
  return (
    <nav aria-label="Settings sections" className="flex flex-col gap-0.5">
      <div className="px-1 pb-1 pt-4">
        <input
          ref={input}
          type="search"
          aria-label="Search settings"
          placeholder="Search settings"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && hits?.[0]) go(hits[0]);
            if (e.key === "Escape") setQuery("");
          }}
          className={`${pill} w-full py-1.5 text-[12.5px]`}
        />
      </div>
      {hits
        ? (
          <div className="flex flex-col gap-0.5 pt-1" aria-label="Search results">
            {hits.length === 0 && <p className="m-0 px-2 py-1 text-[12px] text-ink-faint">Nothing matches.</p>}
            {hits.slice(0, 30).map((h, i) => (
              <button
                key={`${h.page}:${h.id ?? h.label}:${i}`}
                type="button"
                onClick={() => go(h)}
                className="flex items-baseline gap-2 rounded-md px-2 py-[5px] text-left text-[13px] text-ink-soft hover:bg-hover hover:text-ink"
              >
                <span className="min-w-0 flex-1 truncate">{h.label}</span>
                <span className="shrink-0 text-[11px] text-ink-faint">{h.where}</span>
              </button>
            ))}
          </div>
        )
        : (
          <>
            {(["appearance", "terminals", "agents", "keymap"] as const).map(page)}
            {group("SOURCES")}
            {(["hub", "explore", "embeds", "artifacts"] as const).map(page)}
            {group("PLUGINS")}
            {plugins.map((pl) =>
              row(
                `plugin:${pl.id}`,
                pl.label,
                <span className="text-[12px] text-copper">{pl.glyph}</span>,
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${pl.enabled ? "bg-[--color-active]" : "bg-chipline"}`}
                  title={pl.enabled ? "enabled" : "disabled"}
                />,
              )
            )}
            {page("plugins")}
            <div className="mx-2 my-2 h-px bg-line-soft" />
            {row("about", "About Trame", <InfoIcon />, version && <span className="text-[11px] text-ink-faint">v{version}</span>)}
          </>
        )}
    </nav>
  );
}

export function Settings(
  { section, onSection, onSaved, onOpenDiagnostics, update, updState, updError, onUpdate, onCheckUpdate }: {
    section: string;
    onSection: (s: string) => void;
    onSaved: () => void;
    onOpenDiagnostics: () => void;
    // the app's update state, shared with the update toast
    update: UpdateInfo | null;
    updState: "idle" | "busy" | "done";
    updError?: string;
    onUpdate: () => void;
    onCheckUpdate: () => Promise<void>; // asks GitHub now, not the hour-old answer
  },
) {
  const [data, setData] = useState<SettingsData | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    getSettings().then(setData).catch(() => setFailed(true));
  }, []);
  const saver = useSave(onSaved);
  const local = useSaved(); // the settings kept in web storage apply at once
  const [keymapQuery, setKeymapQuery] = useState("");

  // a search hit: scroll its row into view and flash it
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const h = (e: Event) => {
      const { id, keymap } = (e as CustomEvent<Find>).detail;
      if (keymap) setKeymapQuery(keymap);
      if (!id) return;
      requestAnimationFrame(() => {
        const el = scroller.current?.querySelector<HTMLElement>(`[data-setting="${id}"]`);
        if (!el) return;
        el.scrollIntoView({ block: "center" });
        el.animate([{ background: "color-mix(in srgb, var(--color-copper) 18%, transparent)" }, { background: "transparent" }], {
          duration: 1600,
        });
      });
    };
    addEventListener(FIND, h);
    return () => removeEventListener(FIND, h);
  }, []);
  useEffect(() => {
    if (section !== "keymap") setKeymapQuery("");
  }, [section]);

  const loading = !data && !failed;
  const body = failed
    ? <p className="m-0 px-6 py-8 text-[12.5px] text-blocked">Couldn't load the settings. Reopen Settings to retry.</p>
    : section === "appearance"
    ? <AppearancePage data={data} saver={saver} local={local} />
    : section === "terminals"
    ? <TerminalsPage data={data} saver={saver} local={local} onSection={onSection} />
    : section === "agents"
    ? <AgentsPage data={data} saver={saver} local={local} />
    : section === "keymap"
    ? (
      <SettingsPage
        title="Keymap"
        lede={
          <>
            Every shortcut, by action. Changes apply at once, in this browser. Keys a shell gets as other input are under{" "}
            <button type="button" className="text-copper hover:underline" onClick={() => onSection("terminals")}>Terminals</button>.
          </>
        }
      >
        <KeymapSettings key={keymapQuery} initialQuery={keymapQuery} />
      </SettingsPage>
    )
    : section === "hub"
    ? data && <HubPage data={data} setData={setData} saver={saver} />
    : section === "explore"
    ? data && <ExplorePage data={data} saver={saver} />
    : section === "embeds"
    ? data && <EmbedsPage data={data} saver={saver} />
    : section === "artifacts"
    ? data && <ArtifactsSettingsPage data={data} saver={saver} />
    : section === "about"
    ? (
      <AboutPage
        update={update}
        updState={updState}
        updError={updError}
        onUpdate={onUpdate}
        onCheckUpdate={onCheckUpdate}
        onOpenDiagnostics={onOpenDiagnostics}
      />
    )
    : section === "plugins"
    ? (
      <div className="mx-auto flex w-full max-w-[760px] flex-col gap-3 px-6 py-8">
        <PluginList onOpen={(id) => onSection(`plugin:${id}`)} />
      </div>
    )
    : section.startsWith("plugin:")
    ? (
      <div className="mx-auto flex w-full max-w-[760px] flex-col gap-3 px-6 py-8">
        <PluginPage id={section.slice("plugin:".length)} />
      </div>
    )
    : null;
  return (
    <div ref={scroller} className="flex-1 overflow-y-auto" aria-busy={loading}>
      {body}
    </div>
  );
}

type Saver = ReturnType<typeof useSave>;
type Local = ReturnType<typeof useSaved>;
type PageProps = { data: SettingsData | null; saver: Saver; local: Local };

function AppearancePage({ data, saver, local }: PageProps) {
  const [theme, setTheme] = useState(getTheme);
  const [scale, setScale] = useState(getScale);
  const [name, setName] = useState<string | null>(null);
  const [avatar, setAvatar] = useState<string | null>(null);
  useEffect(() => {
    if (!data) return;
    setName(data.authorName ?? "");
    setAvatar(data.authorAvatar ?? "");
  }, [data]);
  const saveAvatar = (v: string) => {
    setAvatar(v);
    void saver.save("avatar", { authorAvatar: v });
  };
  return (
    <SettingsPage title="Appearance" lede="How Trame looks, and who you are on comments. Changes save as you make them.">
      <Card title="LOOK">
        <Row id="theme" label={S.theme.label} scope="browser" status={local.status("theme")}>
          <div className={track}>
            {(["system", "light", "dark"] as Theme[]).map((t) => (
              <button
                key={t}
                type="button"
                aria-pressed={t === theme}
                className={`${seg(t === theme)} capitalize`}
                onClick={() => {
                  setTheme(t);
                  applyTheme(t);
                  local.mark("theme", { state: "saved" });
                }}
              >
                {t}
              </button>
            ))}
          </div>
        </Row>
        <Row id="scale" label={S.scale.label} help={S.scale.help} scope="browser" status={local.status("scale")}>
          <div className={track}>
            {SCALES.map((s) => (
              <button
                key={s}
                type="button"
                aria-pressed={s === scale}
                className={seg(s === scale)}
                onClick={() => {
                  setScale(s);
                  applyScale(s);
                  local.mark("scale", { state: "saved" });
                }}
              >
                {Math.round(s * 100)}%
              </button>
            ))}
          </div>
        </Row>
      </Card>
      <Card title="YOU">
        <Row id="name" label={S.name.label} help={S.name.help} scope="machine" status={saver.status("name")}>
          <input
            className={`${pill} w-56 text-[12.5px]`}
            aria-label="Your name"
            placeholder="Your name"
            value={name ?? ""}
            disabled={name === null}
            maxLength={40}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => name !== null && name.trim() !== (data?.authorName ?? "") && void saver.save("name", { authorName: name.trim() })}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          />
        </Row>
        <Row id="avatar" label={S.avatar.label} help={S.avatar.help} scope="machine" status={saver.status("avatar")}>
          {avatar && (
            <button type="button" className="text-[11.5px] text-ink-muted hover:text-blocked" onClick={() => saveAvatar("")}>
              Remove
            </button>
          )}
          <button
            type="button"
            title={avatar ? "change avatar" : "choose an avatar image"}
            aria-label={avatar ? "Change avatar" : "Choose an avatar"}
            disabled={avatar === null}
            className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-full border border-chipline bg-panel text-ink-muted transition-colors hover:border-ink-faint"
            onClick={async () => {
              const res = await fetch("/api/pick-image", { method: "POST" }).then((r) => r.json()).catch(() => null);
              if (res?.dataUri) saveAvatar(await dataUriToIcon(res.dataUri));
            }}
          >
            {avatar ? <img src={avatar} alt="" className="h-full w-full object-cover" /> : <span className="text-[14px]">＋</span>}
          </button>
        </Row>
      </Card>
    </SettingsPage>
  );
}

// mirrors settings::terminal_limit
const TERM_LIMIT = { min: 8, max: 256 };

function TerminalsPage({ data, saver, local, onSection }: PageProps & { onSection: (s: string) => void }) {
  const [limit, setLimit] = useState<number | null>(null);
  const [previewSize, setPreviewSizeState] = useState(getPreviewSize);
  const [bubbleOn, setBubbleOn] = useSelectionBubble();
  useEffect(() => {
    if (data) setLimit(data.terminalLimit);
  }, [data]);
  return (
    <SettingsPage title="Terminals" lede="Shells, what they show, and the keys they get. Changes save as you make them.">
      <Card title="SHELLS">
        <Row id="termLimit" label={S.termLimit.label} help={S.termLimit.help} scope="machine" status={saver.status("termLimit")}>
          {limit !== null && (
            <Stepper
              value={limit}
              min={TERM_LIMIT.min}
              max={TERM_LIMIT.max}
              label="open shells at most"
              onCommit={(n) => {
                setLimit(n);
                void saver.save("termLimit", { terminalLimit: n });
              }}
            />
          )}
        </Row>
        <Row id="preview" label={S.preview.label} help={S.preview.help} scope="browser" status={local.status("preview")}>
          <div className={track}>
            {(Object.keys(PREVIEW_SIZES) as PreviewSize[]).map((s) => (
              <button
                key={s}
                type="button"
                aria-pressed={s === previewSize}
                className={seg(s === previewSize)}
                title={`up to ${PREVIEW_SIZES[s].w}×${PREVIEW_SIZES[s].h}`}
                onClick={() => {
                  setPreviewSizeState(s);
                  setPreviewSize(s);
                  local.mark("preview", { state: "saved" });
                }}
              >
                {s === "xl" ? "XL" : PREVIEW_SIZES[s].label}
              </button>
            ))}
          </div>
        </Row>
        <Row id="bubble" label={S.bubble.label} help={S.bubble.help} scope="browser" status={local.status("bubble")}>
          <Toggle
            on={bubbleOn}
            onChange={(v) => {
              setBubbleOn(v);
              local.mark("bubble", { state: "saved" });
            }}
          />
        </Row>
      </Card>
      <Card>
        <Row id="shellKeys" label={S.shellKeys.label} help={S.shellKeys.help} scope="browser" wide>
          <KeyBindingsSettings />
        </Row>
      </Card>
      <Card>
        <div className="flex items-center justify-between px-4 py-2.5 text-[13px] text-ink-soft">
          Terminal shortcuts: tabs, splits, font size
          <button type="button" className="text-[12.5px] text-copper hover:underline" onClick={() => onSection("keymap")}>
            Open in Keymap →
          </button>
        </div>
      </Card>
    </SettingsPage>
  );
}

// mirrors normalize_agent_presence in settings.rs
const clampMinutes = (p: AgentPresenceSettings) => {
  const clamp = (v: number, def: number, lo: number, hi: number) =>
    Number.isFinite(v) && v > 0 ? Math.min(hi, Math.max(lo, Math.round(v))) : def;
  const liveMinutes = clamp(p.liveMinutes, 2, 1, 30);
  return { liveMinutes, staleMinutes: clamp(p.staleMinutes, 30, Math.max(5, liveMinutes), 240) };
};

function AgentsPage({ data, saver, local }: PageProps) {
  const [p, setP] = useState<AgentPresenceSettings | null>(null);
  const [agyMode, setAgyMode] = useState<import("../api").AgyMode>("default");
  const [foldOlder, setFoldOlder] = useFoldOlder();
  useEffect(() => {
    if (data) {
      setP(data.agentPresence);
      setAgyMode(data.agyMode ?? (data.agySandboxSkipPermissions ? "skip" : "default"));
    }
  }, [data]);
  // each presence change saves the whole block, marked on the row that changed
  const set = (id: Key, patch: Partial<AgentPresenceSettings>) => {
    if (!p) return;
    const next = { ...p, ...patch };
    const fixed = { ...next, ...clampMinutes(next) };
    setP(fixed);
    void saver.save(id, { agentPresence: fixed });
  };
  const fields: [keyof AgentPresenceSettings["fields"], string][] = [
    ["harness", "Harness"],
    ["provider", "Provider"],
    ["model", "Model"],
    ["tokens", "Tokens"],
    ["step", "Last step"],
  ];
  const rowFlags: [keyof Pick<AgentPresenceSettings, "chip" | "tint" | "timer" | "motion">, string][] = [
    ["chip", "Pulsing chip"],
    ["tint", "Tint"],
    ["timer", "Timer"],
    ["motion", "Animations"],
  ];
  return (
    <SettingsPage title="Agents" lede="How each agent runs, the accounts it uses, and how it shows on your todos. Changes save as you make them.">
      <AgentRunCard
        saved={local}
        agyMode={agyMode}
        agyModeStatus={saver.status("agyMode")}
        onAgyMode={(v) => {
          setAgyMode(v);
          void saver.save("agyMode", { agyMode: v });
        }}
      />
      <ClaudeAccountsCard />
      {p && (
        <Card title="ON YOUR TODOS">
          <Row id="marker" label={S.marker.label} help={S.marker.help} scope="machine" status={saver.status("marker")}>
            <div className={track}>
              {([["ring", "Spinning checkbox"], ["rail", "Gutter rail"]] as const).map(([m, l]) => (
                <button key={m} type="button" aria-pressed={p.marker === m} className={seg(p.marker === m)} onClick={() => set("marker", { marker: m })}>
                  {l}
                </button>
              ))}
            </div>
          </Row>
          <Row id="activity" label={S.activity.label} help={S.activity.help} scope="machine" status={saver.status("activity")} wide>
            <div className="flex flex-wrap items-center gap-3">
              <div className={track}>
                {([["always", "Always"], ["hover", "Hover"], ["off", "Off"]] as const).map(([a, l]) => (
                  <button key={a} type="button" aria-pressed={p.activity === a} className={seg(p.activity === a)} onClick={() => set("activity", { activity: a })}>
                    {l}
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {fields.map(([k, l]) => (
                  <ChipToggle key={k} on={p.fields[k]} label={l} onChange={(v) => set("activity", { fields: { ...p.fields, [k]: v } })} />
                ))}
              </div>
            </div>
          </Row>
          <Row id="rowStyle" label={S.rowStyle.label} help={S.rowStyle.help} scope="machine" status={saver.status("rowStyle")}>
            <div className="flex flex-wrap justify-end gap-1.5">
              {rowFlags.map(([k, l]) => <ChipToggle key={k} on={p[k]} label={l} onChange={(v) => set("rowStyle", { [k]: v })} />)}
            </div>
          </Row>
          <Row id="liveStale" label={S.liveStale.label} help={S.liveStale.help} scope="machine" status={saver.status("liveStale")}>
            <Stepper value={p.liveMinutes} min={1} max={30} label="live minutes" onCommit={(n) => set("liveStale", { liveMinutes: n })} />
            <span className="text-[11.5px] text-ink-faint">then</span>
            <Stepper
              value={p.staleMinutes}
              min={Math.max(5, p.liveMinutes)}
              max={240}
              label="stale minutes"
              onCommit={(n) => set("liveStale", { staleMinutes: n })}
            />
            <span className="text-[11.5px] text-ink-faint">min</span>
          </Row>
          <div className="px-4 py-3">
            <PresencePreview p={p} />
          </div>
        </Card>
      )}
      <Card title="IN THE SIDEBAR">
        <Row id="foldOlder" label={S.foldOlder.label} help={S.foldOlder.help} scope="browser" status={local.status("foldOlder")}>
          <div className={track}>
            {(Object.keys(FOLD_OLDER) as FoldOlder[]).map((v) => (
              <button
                key={v}
                type="button"
                aria-pressed={v === foldOlder}
                className={seg(v === foldOlder)}
                onClick={() => {
                  setFoldOlder(v);
                  local.mark("foldOlder", { state: "saved" });
                }}
              >
                {FOLD_OLDER[v]}
              </button>
            ))}
          </div>
        </Row>
      </Card>
      <RelayCard />
    </SettingsPage>
  );
}

// connecting tests the hub first, then saves and syncs: a half-typed address is never saved
function HubPage({ data, setData, saver }: { data: SettingsData; setData: (d: SettingsData) => void; saver: Saver }) {
  const [url, setUrl] = useState(data.hubSource === "settings" ? data.hubApi : "");
  const [token, setToken] = useState("");
  const [state, setState] = useState<{ s: "idle" | "busy" | "ok" | "fail"; tls?: boolean; error?: string }>({ s: "idle" });
  const changed = url.trim() !== (data.hubSource === "settings" ? data.hubApi : "") || token.trim() !== "";
  const connect = async () => {
    setState({ s: "busy" });
    const r = await testHub(url.trim(), token.trim()).catch((e: Error) => ({ ok: false as const, error: e.message, tls: false }));
    if (!r.ok) return setState({ s: "fail", error: r.error ?? "the hub did not answer" });
    setState({ s: "ok", tls: r.tls });
    if (await saver.save("hub", { hubApi: url.trim(), hubApiToken: token.trim() })) {
      setToken("");
      syncNow().catch(() => {});
      getSettings().then(setData).catch(() => {});
    }
  };
  const disconnect = async () => {
    if (await saver.save("hub", { hubApi: "" })) {
      setUrl("");
      setState({ s: "idle" });
      getSettings().then(setData).catch(() => {});
    }
  };
  const button = "rounded-md border border-chipline px-2.5 py-1 text-[12px] text-ink-soft hover:text-ink disabled:opacity-40";
  return (
    <SettingsPage
      title="Sync hub"
      lede={
        data.hubSource === "env"
          ? "Syncing through the hub in TRACKER_HUB_API. Connecting here takes over."
          : data.hubSource === "settings"
          ? "This machine syncs its sessions and pages through this hub."
          : "Not connected: this machine keeps its data to itself. Connect tests the hub, then saves."
      }
    >
      <Card title="HUB">
        <Row id="hub" label={S.hub.label} help={S.hub.help} scope="machine" status={saver.status("hub")}>
          <input
            className={`${pill} w-72 font-mono text-[11.5px]`}
            aria-label="Hub address"
            placeholder="https://192.168.1.x:8443"
            value={url}
            spellCheck={false}
            onChange={(e) => {
              setUrl(e.target.value);
              setState({ s: "idle" });
            }}
          />
        </Row>
        <Row id="hubToken" label={S.hubToken.label} help={S.hubToken.help} scope="machine">
          <input
            type="password"
            className={`${pill} w-72 font-mono text-[11.5px]`}
            aria-label="Device token"
            placeholder={data.hubHasToken ? "•••••• (saved)" : "device token"}
            title={data.hubHasToken ? "a token is saved: type to replace it" : "the device token minted on the hub"}
            value={token}
            onChange={(e) => {
              setToken(e.target.value);
              setState({ s: "idle" });
            }}
          />
        </Row>
        <div className="flex min-w-0 items-center gap-2 px-4 py-2.5">
          {state.s === "ok" && <span className="text-[11.5px] text-[--color-active]">✓ connected{state.tls ? " · TLS" : " · no TLS!"}</span>}
          {state.s === "fail" && <span className="min-w-0 truncate text-[11.5px] text-blocked" title={state.error}>✕ {state.error}</span>}
          <span className="flex-1" />
          {data.hubSource === "settings" && !changed && (
            <button type="button" className={button} onClick={() => void disconnect()}>Disconnect</button>
          )}
          <button
            type="button"
            className="rounded-md bg-copper px-3 py-1 text-[12px] font-medium text-copper-ink hover:brightness-110 disabled:opacity-40"
            disabled={state.s === "busy" || !url.trim() || !changed}
            onClick={() => void connect()}
          >
            {state.s === "busy" ? "Connecting…" : "Connect"}
          </button>
        </div>
      </Card>
    </SettingsPage>
  );
}

function ExplorePage({ data, saver }: { data: SettingsData; saver: Saver }) {
  return (
    <SettingsPage
      title="Explore folders"
      lede={
        <>
          Folders scanned 4 levels deep for <code>.html</code> reports, searchable in Explore beside published ones. A folder saves
          when you leave its field.{data.source === "env" && data.paths.length > 0 && " Now coming from TRACKER_REPORT_PATHS: a folder saved here takes over."}
        </>
      }
    >
      <Card>
        <Row id="reports" label={S.reports.label} scope="machine" status={saver.status("reports")} wide>
          <PathList
            saved={data.source === "env" ? [] : data.paths}
            placeholder="~/Projects or /absolute/path"
            addLabel="＋ Add folder"
            onCommit={(reportPaths) => void saver.save("reports", { reportPaths })}
          />
        </Row>
      </Card>
      <Card>
        <Row
          id="ignore"
          label={S.ignore.label}
          scope="machine"
          status={saver.status("ignore")}
          wide
          help={
            <>
              A folder <em>name</em> (<code>htmlcov</code>) ignores it anywhere; a <em>path</em> (<code>~/Projects/x/devops</code>)
              ignores that subtree; <em>globs</em> work too (<code>~/Projects/**/coverage</code>). <code>node_modules</code>,{" "}
              <code>.git</code>, <code>dist</code>… are always ignored.
            </>
          }
        >
          <PathList
            saved={data.ignore ?? []}
            placeholder="externals, or ~/path/to/skip"
            addLabel="＋ Add ignore"
            onCommit={(ignorePaths) => void saver.save("ignore", { ignorePaths })}
          />
        </Row>
      </Card>
    </SettingsPage>
  );
}

function EmbedsPage({ data, saver }: { data: SettingsData; saver: Saver }) {
  return (
    <SettingsPage
      title="Embeds"
      lede={
        <>
          Hosts whose <code>https</code> pages an <code>embed</code> block may show in an iframe. None means embeds are off.
        </>
      }
    >
      <Card>
        <Row id="embedHosts" label={S.embedHosts.label} help="A host name, like grafana.example.com." scope="machine" status={saver.status("embedHosts")} wide>
          <PathList
            saved={data.embedHosts ?? []}
            placeholder="grafana.example.com"
            addLabel="＋ Add host"
            suggest={false}
            onCommit={(hosts) => void saver.save("embedHosts", { embedHosts: hosts.map((h) => h.toLowerCase()) })}
          />
        </Row>
      </Card>
    </SettingsPage>
  );
}

function ArtifactsSettingsPage({ data, saver }: { data: SettingsData; saver: Saver }) {
  return (
    <SettingsPage
      title="Artifacts"
      lede={
        <>
          Hosts an artifact may call with <code>trame.fetch</code>. Trame makes the call, so the API needs no CORS, and it
          carries only the headers the artifact sets. An artifact asks before calling a new host; local addresses (localhost,
          127.0.0.1, 192.168.x.x…) are only reachable once added here.
        </>
      }
    >
      <Card>
        <Row
          id="artifactHosts"
          label={S.artifactHosts.label}
          help="A host name or address, like api.example.com or 127.0.0.1."
          scope="machine"
          status={saver.status("artifactHosts")}
          wide
        >
          <PathList
            saved={data.artifactHosts ?? []}
            placeholder="api.example.com"
            addLabel="＋ Add host"
            suggest={false}
            onCommit={(hosts) => void saver.save("artifactHosts", { artifactHosts: hosts.map((h) => h.toLowerCase()) })}
          />
        </Row>
      </Card>
    </SettingsPage>
  );
}

function AboutPage(
  { update, updState, updError, onUpdate, onCheckUpdate, onOpenDiagnostics }: {
    update: UpdateInfo | null;
    updState: "idle" | "busy" | "done";
    updError?: string;
    onUpdate: () => void;
    onCheckUpdate: () => Promise<void>;
    onOpenDiagnostics: () => void;
  },
) {
  const demoAvailable = useDemoAvailable();
  const configFile = useRef<HTMLInputElement>(null);
  const [cfgMsg, setCfgMsg] = useState<string | null>(null);
  const [cfgErr, setCfgErr] = useState<string | null>(null);
  const [cfgWarnings, setCfgWarnings] = useState<string[]>([]);
  const onExport = () => {
    setCfgErr(null);
    setCfgWarnings([]);
    void downloadConfig("trame-config.json").then(
      () => setCfgMsg("Exported trame-config.json (no secrets)."),
      (e) => setCfgErr(e instanceof Error ? e.message : String(e)),
    );
  };
  const onImport = async (picked: File | undefined) => {
    if (!picked) return;
    setCfgErr(null);
    setCfgMsg(null);
    setCfgWarnings([]);
    try {
      const res = await importConfig(await readJsonFile(picked));
      reloadBots();
      setCfgMsg(formatImportSummary(res));
      setCfgWarnings(res.warnings);
    } catch (e) {
      setCfgErr(e instanceof Error ? e.message : String(e));
    }
  };
  // re-check on open, and on demand; a ref, as the app's callback changes every render
  const checkUpdate = useRef(onCheckUpdate);
  checkUpdate.current = onCheckUpdate;
  const [checking, setChecking] = useState(false);
  const checkNow = () => {
    setChecking(true);
    void checkUpdate.current().finally(() => setChecking(false));
  };
  useEffect(checkNow, []);
  const restartBtn = (
    <button
      type="button"
      className="rounded-md bg-copper px-2.5 py-1 text-[11.5px] font-medium text-copper-ink hover:brightness-110"
      onClick={() => restartApp().catch(() => {})}
    >
      ✓ {update && updateLabel(update)} ready — restart
    </button>
  );
  const link = "text-[11px] text-ink-muted underline decoration-chipline underline-offset-2 hover:text-ink-soft disabled:no-underline disabled:opacity-60";
  return (
    <SettingsPage title="About Trame">
      <Card>
        <Row
          id="version"
          label={`Trame v${update?.current ?? "…"}`}
          help={
            update?.available
              ? `${updateLabel(update)} available`
              : update?.applied
              ? "An update is installed."
              : update?.off
              ? `Update checks off: ${update.off}`
              : update?.checked === false
              ? `Couldn't check: ${update.error ?? "GitHub unreachable"}`
              : update
              ? "Up to date"
              : "Checking for updates…"
          }
        >
          {update?.available && (
            <button type="button" className={link} onClick={() => openInBrowser(update.releaseUrl)}>release notes</button>
          )}
          {update && !update.available && !update.applied && !update.off && (
            <button type="button" disabled={checking} onClick={checkNow} className={link}>
              {checking ? "checking…" : "check now"}
            </button>
          )}
          {update?.available && updState !== "done" && (
            <button
              type="button"
              className="rounded-md bg-copper px-2.5 py-1 text-[11.5px] font-medium text-copper-ink hover:brightness-110 disabled:opacity-60"
              disabled={updState === "busy" || !!update.building}
              onClick={onUpdate}
            >
              {updState === "busy" || update.building ? update.rebuild ? "Rebuilding…" : "Updating…" : update.canSelfUpdate ? "Update now" : "Open release"}
            </button>
          )}
          {((update?.available && updState === "done") || (!update?.available && update?.applied)) && restartBtn}
        </Row>
        {update?.building && (
          <div className="px-4 py-2.5">
            <RebuildProgress building={update.building} />
          </div>
        )}
        {updError && <p role="alert" className="m-0 px-4 py-2 text-[11.5px] text-blocked">{updError}</p>}
        <Row id="config" label={S.config.label} help={S.config.help}>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className="rounded-md border border-chipline px-2.5 py-1 text-[11.5px] text-ink-muted hover:text-ink-soft"
              onClick={onExport}
            >
              Export config
            </button>
            <button
              type="button"
              className="rounded-md border border-chipline px-2.5 py-1 text-[11.5px] text-ink-muted hover:text-ink-soft"
              onClick={() => configFile.current?.click()}
            >
              Import config…
            </button>
            <input
              ref={configFile}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(e) => (void onImport(e.target.files?.[0]), (e.target.value = ""))}
            />
          </div>
        </Row>
        {cfgMsg && <p className="m-0 px-4 py-2 text-[11.5px] text-ink-soft">{cfgMsg}</p>}
        {cfgWarnings.map((w) => <p key={w} className="m-0 px-4 py-1 text-[11px] text-ink-muted">Warning: {w}</p>)}
        {cfgErr && <p role="alert" className="m-0 px-4 py-2 text-[11.5px] text-blocked">{cfgErr}</p>}
        <Row id="diagnostics" label={S.diagnostics.label} help={S.diagnostics.help}>
          <button
            type="button"
            className="rounded-md border border-chipline px-2.5 py-1 text-[11.5px] text-ink-muted hover:text-ink-soft"
            onClick={onOpenDiagnostics}
          >
            Open diagnostics →
          </button>
        </Row>
        {demoAvailable && (
          <Row id="demo" label={S.demo.label} help={S.demo.help}>
            <DemoLauncher />
          </Row>
        )}
      </Card>
    </SettingsPage>
  );
}
