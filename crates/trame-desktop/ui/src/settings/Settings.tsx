// Adapted from Trame app/web/src/app/Settings.tsx at v0.38.0 (licenses/trame-MIT.txt).
import { type ReactNode, useEffect, useRef, useState } from "react";
import { AgentRunCard, ClaudeAccountsCard, RelayCard } from "../agents/AgentViewSettings";
import { downloadConfig, formatImportSummary, importConfig, readJsonFile, reloadBots } from "../agents/bot-api";
import { notifyPresenceSettings } from "../agents/presence";
import {
  type AppStatus, applyUpdate, completePath, getPlugins, getSettings, getUpdate, openInBrowser, type PluginManifest, restartApp,
  type RemoteControl, type Settings as Config, syncNow, testHub, type UpdateInfo, updateLabel,
} from "../api";
import { DemoLauncher, useDemoAvailable } from "../app/Demo";
import { ACTIONS } from "../app/keymap";
import { pill, seg } from "../modals/modal-ui";
import type { HostRef } from "../reconciler";
import { scrollElementIntoView } from "../reconciler";
import { resizeImage } from "../reconciler/services";
import { SECTION_LABEL } from "../term/controls";
import { IconButton } from "../ui/ui";
import { AgentViewIcon, EmbedIcon, FolderIcon, InfoIcon, KeyboardIcon, MoonIcon, SlidersIcon, SyncIcon, TerminalIcon } from "../ui/icons";
import { FOLD_OLDER, type FoldOlder, useFoldOlder } from "../term/fold-older";
import { PresenceCard } from "./AgentPresenceSection";
import { KeymapSettings } from "./KeymapSettings";
import { SCALES, setAppearance, useScale, useTheme, type Theme } from "./preferences";
import {
  Card, type Find, Row, SETTINGS_FIND, SETTINGS_SAVED, SettingsPage, Toggle, track, useSave, useSaved,
} from "./settings-ui";
import { TerminalCards } from "./TerminalPreferences";
import { openWhatsNew } from "../screens/WhatsNew";

// Settings' pages; a plugin's own page is `plugin:<id>`, listed under Plugins
type Page = "appearance" | "terminals" | "agents" | "keymap" | "hub" | "explore" | "embeds" | "plugins" | "about";
const PAGES: { id: Page; label: string; icon: ReactNode }[] = [
  { id: "appearance", label: "Appearance", icon: <MoonIcon /> },
  { id: "terminals", label: "Terminals", icon: <TerminalIcon /> },
  { id: "agents", label: "Agents", icon: <AgentViewIcon /> },
  { id: "keymap", label: "Keymap", icon: <KeyboardIcon /> },
  { id: "hub", label: "Sync hub", icon: <SyncIcon /> },
  { id: "explore", label: "Explore folders", icon: <FolderIcon /> },
  { id: "embeds", label: "Embeds", icon: <EmbedIcon /> },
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
  name: { page: "appearance", label: "Your name", help: "The author of comments you write. Empty falls back to this machine's node id.", words: "author" },
  avatar: { page: "appearance", label: "Avatar", help: "Shown next to your comments.", words: "picture image photo" },
  autoSuspend: { page: "terminals", label: "Suspend idle agents", help: "After this long with no output or typing, to free memory. Skips agents that are working, wait on you, or left a shell or monitor running.", words: "auto suspend sleep idle memory timeout" },
  relayWake: { page: "terminals", label: "Wake agents for messages", help: "An idle agent gets a line in its prompt when another agent messages it through agent-relay, 12 times an hour at most. Off, it reads the message at its next prompt.", words: "agent-relay relay mail notify idle listen" },
  termLimit: { page: "terminals", label: "Awake shells at most", help: "Suspended tabs don't count. One more awake shell is refused; each keeps up to 1 MB of scrollback. 8–256.", words: "terminal limit maximum suspended" },
  preview: { page: "terminals", label: "Image preview", help: "Hover an image path in a shell; click for full size." },
  clickLinks: {
    page: "terminals", label: "Open links with one click",
    help: "Also while a program takes the mouse, like Claude Code fullscreen, which otherwise wants Ctrl+click.", words: "url browser ctrl hyperlink",
  },
  bubble: { page: "terminals", label: "Copy / Reply bubble", help: "Shows over text you select in a shell.", words: "selection" },
  shellKeys: { page: "terminals", label: "Keys sent to the shell", help: "Typed as other input, like Konsole: ^U is Ctrl+U, \\e is Escape.", words: "key bindings konsole" },
  runIn: { page: "agents", label: "Run each agent in", words: "agent view beta terminal" },
  accounts: { page: "agents", label: "Claude accounts", words: "login email color" },
  marker: { page: "agents", label: "Status marker", help: "How a todo shows an agent working on it.", words: "presence checkbox rail" },
  activity: { page: "agents", label: "Activity line", help: "Under the todo: what the agent is doing.", words: "presence" },
  rowStyle: { page: "agents", label: "Row", help: "How the todo's row moves while an agent works.", words: "presence tint timer animation" },
  liveStale: { page: "agents", label: "Live, then stale", help: "Minutes since an agent was last seen before it shows as live, then as stale.", words: "presence" },
  remoteControl: {
    page: "agents",
    label: "Your other machines",
    help: "What your other machines on this hub may do with this machine's agent view runs. Watch shows their conversation and pending approvals there. Control also lets them send prompts, answer approvals, stop and resume them, and start new agents here.",
  },
  remoteRoots: {
    page: "agents", label: "Folders they may start agents in",
    help: "Besides the checkouts and worktrees of your projects' repos. Every repo inside is offered. Only folders inside your home, never the home itself or a hidden folder.",
    words: "remote allowed roots start",
  },
  remoteSandbox: {
    page: "agents", label: "Sandbox the agents they start",
    help: "Linux, Claude and Codex only. A sandboxed agent reads the folder but can't change it, and has no access to the rest of your home.",
    words: "remote bubblewrap isolate",
  },
  agySandbox: {
    page: "agents",
    label: "Gemini launch mode",
    help: "Default flags for Gemini: Auto passes --sandbox --mode auto (keeps /grill-me working); Skip passes --sandbox --dangerously-skip-permissions. Right-click a Gemini agent › Restart with… to change one.",
    words: "agy gemini sandbox mode auto yolo dangerously skip permissions approve grill",
  },
  foldOlder: { page: "agents", label: "Fold idle agents after", help: "In the sidebar, agents idle longer than this fold into one row at the bottom of their project.", words: "older hide collapse sidebar stale" },
  relay: { page: "agents", label: "Manage the relay with Trame", words: "agent relay" },
  hub: { page: "hub", label: "Hub address", help: "The hub's API URL.", words: "sync url" },
  hubToken: { page: "hub", label: "Device token", help: "Minted on the hub for this machine.", words: "sync" },
  reports: { page: "explore", label: "Report folders", words: "explore html scan" },
  ignore: { page: "explore", label: "Ignore", words: "explore exclude skip" },
  embedHosts: { page: "embeds", label: "Allowed hosts", words: "iframe embed" },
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
    ...ACTIONS.filter((a) => has(`${a.label} shortcut key`)).map((a) => ({ page: "keymap", label: a.label, where: "Keymap", keymap: a.label })),
    ...plugins.filter((p) => has(`${p.label} ${p.description ?? ""} plugin`)).map((p) => ({ page: `plugin:${p.id}`, label: p.label, where: "Plugins" })),
  ];
};

// the Settings view's sidebar column: search, its pages in groups, each plugin under Plugins, About last
export function SettingsNav(
  { section, onSection, plugins: installed, focusSearch = 0, version }: {
    section: string;
    onSection: (s: string) => void;
    plugins?: PluginManifest[];
    focusSearch?: number; // focuses the search box when it changes (Ctrl+,)
    version?: string;
  },
) {
  const current = settingsSection(section);
  const [fetched, setFetched] = useState<PluginManifest[]>([]);
  const plugins = installed ?? fetched;
  const [data, setData] = useState<Config | null>(null);
  const [query, setQuery] = useState("");
  const input = useRef<HostRef>(null);
  // refetched per page and after a save, so counts and plugin dots follow
  useEffect(() => {
    const load = () => {
      if (!installed) getPlugins().then(setFetched).catch(() => {});
      getSettings().then(setData).catch(() => {});
    };
    load();
    window.addEventListener(SETTINGS_SAVED, load);
    return () => window.removeEventListener(SETTINGS_SAVED, load);
  }, [current, installed]);
  useEffect(() => {
    if (focusSearch) input.current?.focus();
  }, [focusSearch]);
  const count: Partial<Record<Page, string>> = data && Array.isArray(data.paths)
    ? {
      hub: data.hubSource ? "on" : "off",
      explore: data.paths.length ? String(data.paths.length) : "",
      embeds: data.embedHosts?.length ? String(data.embedHosts.length) : "",
    }
    : {};
  const row = (id: string, text: ReactNode, icon: ReactNode, aside?: ReactNode) => (
    <button
      type="button"
      key={id}
      id={`settings-nav-${id}`}
      aria-current={current === id ? "page" : undefined}
      onClick={() => onSection(id)}
      className={`flex flex-row items-center gap-2.5 rounded-md py-[6px] pl-2 pr-2 text-left text-[13px] ${
        current === id ? "bg-active-row font-medium text-ink" : "text-ink-muted hover:text-ink-soft"
      }`}
    >
      <span className="flex w-4 shrink-0 flex-row justify-center">{icon}</span>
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
    setTimeout(() => {
      window.dispatchEvent(new CustomEvent<Find>(SETTINGS_FIND, { detail: { id: h.id, keymap: h.keymap } }));
      if (h.id) scrollElementIntoView(`setting-${h.id}`);
    }, 80);
  };
  return (
    <div aria-label="Settings sections" className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 pb-3">
      <div className="px-1 pb-1 pt-4">
        <input
          ref={input}
          id="settings-search"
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
          <div aria-label="Search results" className="flex flex-col gap-0.5 pt-1">
            {hits.length === 0 && <span className="px-2 py-1 text-[12px] text-ink-faint">Nothing matches.</span>}
            {hits.slice(0, 30).map((h, i) => (
              <button
                key={`${h.page}:${h.id ?? h.label}:${i}`}
                type="button"
                onClick={() => go(h)}
                className="flex flex-row items-baseline gap-2 rounded-md px-2 py-[5px] text-left text-[13px] text-ink-soft hover:bg-hover hover:text-ink"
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
            {(["hub", "explore", "embeds"] as const).map(page)}
            {group("PLUGINS")}
            {plugins.map((pl) =>
              row(
                `plugin:${pl.id}`,
                pl.label,
                <span className="text-[12px] text-copper">{pl.glyph}</span>,
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${pl.enabled ? "bg-active" : "bg-chipline"}`} title={pl.enabled ? "enabled" : "disabled"} />,
              )
            )}
            {page("plugins")}
            <div className="mx-2 my-2 h-px bg-line-soft" />
            {row("about", "About Trame", <InfoIcon />, version && <span className="text-[11px] text-ink-faint">v{version}</span>)}
          </>
        )}
    </div>
  );
}

export function Settings({ section, onSection, refresh, onOpenDiagnostics, status }: {
  section: string;
  onSection: (s: string) => void;
  refresh: () => void;
  onOpenDiagnostics: () => void;
  status?: AppStatus | null;
}) {
  const current = settingsSection(section);
  const [data, setData] = useState<Config | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    getSettings().then((value) => {
      if (!Array.isArray(value.paths) || !value.agentPresence) throw new Error("Could not load settings");
      setData(value);
    }).catch(() => setFailed(true));
  }, []);
  const saver = useSave(refresh);
  const local = useSaved(); // the settings kept in local storage apply at once
  const [keymapQuery, setKeymapQuery] = useState("");
  // a search hit on the keymap filters it to its action
  useEffect(() => {
    const h = (e: Event) => {
      const { keymap } = (e as CustomEvent<Find>).detail;
      if (keymap) setKeymapQuery(keymap);
    };
    window.addEventListener(SETTINGS_FIND, h);
    return () => window.removeEventListener(SETTINGS_FIND, h);
  }, []);
  useEffect(() => {
    if (current !== "keymap") setKeymapQuery("");
  }, [current]);
  const props = { data, saver, local };
  const body = failed
    ? <span className="px-6 py-8 text-[12.5px] text-blocked">Couldn't load the settings. Reopen Settings to retry.</span>
    : current === "appearance"
    ? <AppearancePage {...props} />
    : current === "terminals"
    ? (
      <SettingsPage title="Terminals" lede="Shells, what they show, and the keys they get. Changes save as you make them.">
        <TerminalCards data={data} saver={saver} local={local} onSection={onSection} />
      </SettingsPage>
    )
    : current === "agents"
    ? <AgentsPage {...props} />
    : current === "keymap"
    ? (
      <SettingsPage
        title="Keymap"
        lede={
          <>
            Every shortcut, by action. Changes apply at once, in this app. Keys a shell gets as other input are under{" "}
            <button type="button" className="text-copper hover:underline" onClick={() => onSection("terminals")}>Terminals</button>.
          </>
        }
      >
        <KeymapSettings key={keymapQuery} initialQuery={keymapQuery} />
      </SettingsPage>
    )
    : current === "hub"
    ? data && <HubPage data={data} setData={setData} saver={saver} refresh={refresh} />
    : current === "explore"
    ? data && <ExplorePage data={data} saver={saver} />
    : current === "embeds"
    ? data && <EmbedsPage data={data} saver={saver} />
    : current === "about"
    ? <AboutPage status={status} onOpenDiagnostics={onOpenDiagnostics} />
    : null;
  return (
    <div id={`settings-view-${current}`} className="flex min-h-0 flex-1 flex-col overflow-y-auto" aria-busy={!data && !failed}>
      {body}
    </div>
  );
}

type Saver = ReturnType<typeof useSave>;
type Local = ReturnType<typeof useSaved>;
type PageProps = { data: Config | null; saver: Saver; local: Local };

function AppearancePage({ data, saver, local }: PageProps) {
  const theme = useTheme();
  const scale = useScale();
  const [name, setName] = useState<string | null>(null);
  const [avatar, setAvatar] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const fileInput = useRef<HostRef>(null);
  useEffect(() => {
    if (!data) return;
    setName(data.authorName ?? "");
    setAvatar(data.authorAvatar ?? "");
  }, [data]);
  const saveAvatar = (v: string) => {
    setAvatar(v);
    void saver.save("avatar", { authorAvatar: v });
  };
  async function chooseAvatar(file: File | undefined) {
    if (!file) return;
    setPicking(true);
    try {
      let blob: Blob = file;
      if (file.type !== "image/svg+xml") blob = await resizeImage(file, { maxSide: 64, type: "image/png" });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x2000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x2000));
      saveAvatar(`data:${blob.type || "image/png"};base64,${btoa(binary)}`);
    } catch (error) {
      local.mark("avatar", { state: "error", message: String(error) });
    } finally {
      setPicking(false);
    }
  }
  return (
    <SettingsPage title="Appearance" lede="How Trame looks, and who you are on comments. Changes save as you make them.">
      <Card title="LOOK">
        <Row id="theme" label={S.theme.label} scope="browser" status={local.status("theme")}>
          <div className={track}>
            {(["system", "light", "dark"] as Theme[]).map((t) => (
              <button key={t} id={`settings-theme-${t}`} type="button" aria-pressed={t === theme} className={`${seg(t === theme)} capitalize`}
                onClick={() => {
                  setAppearance({ theme: t });
                  local.mark("theme", { state: "saved" });
                }}>
                {t}
              </button>
            ))}
          </div>
        </Row>
        <Row id="scale" label={S.scale.label} help={S.scale.help} scope="browser" status={local.status("scale")}>
          <div className={track}>
            {SCALES.map((s) => (
              <button key={s} id={`settings-scale-${Math.round(s * 100)}`} type="button" aria-pressed={s === scale} className={seg(s === scale)}
                onClick={() => {
                  setAppearance({ scale: s });
                  local.mark("scale", { state: "saved" });
                }}>
                {Math.round(s * 100)}%
              </button>
            ))}
          </div>
        </Row>
      </Card>
      <Card title="YOU">
        <Row id="name" label={S.name.label} help={S.name.help} scope="machine" status={saver.status("name")}>
          <input
            id="settings-author-name"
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
        <Row id="avatar" label={S.avatar.label} help={S.avatar.help} scope="machine" status={saver.status("avatar") ?? local.status("avatar")}>
          {avatar && (
            <button type="button" className="text-[11.5px] text-ink-muted hover:text-blocked" onClick={() => saveAvatar("")}>
              Remove
            </button>
          )}
          <button
            id="settings-avatar-picker"
            type="button"
            title={avatar ? "change avatar" : "choose an avatar image"}
            aria-label={avatar ? "Change avatar" : "Choose an avatar"}
            disabled={avatar === null || picking}
            className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-full border border-chipline bg-panel text-ink-muted hover:border-ink-faint"
            onClick={() => fileInput.current?.click()}
          >
            {avatar ? <img src={avatar} alt="" className="h-full w-full object-cover" /> : <span className="text-[14px]">{picking ? "…" : "＋"}</span>}
          </button>
          <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" className="hidden"
            onChange={(e) => (void chooseAvatar(e.target.files?.[0]), (e.target.value = ""))} />
        </Row>
      </Card>
    </SettingsPage>
  );
}

function AgentsPage({ data, saver, local }: PageProps) {
  const [foldOlder, setFoldOlder] = useFoldOlder();
  return (
    <SettingsPage title="Agents" lede="How each agent runs, the accounts it uses, and how it shows on your todos. Changes save as you make them.">
      <AgentRunCard saved={local} />
      <ClaudeAccountsCard />
      {data && <PresenceCard value={data.agentPresence} status={saver.status}
        onSave={(id, agentPresence) => void saver.save(id, { agentPresence }).then((ok) => ok && notifyPresenceSettings(agentPresence))} />}
      {data && (
        <RemoteCard data={data} saver={saver} />
      )}
      {data && (
        <Card title="GEMINI">
          <Row id="agySandbox" label={S.agySandbox.label} help={S.agySandbox.help} scope="machine" status={saver.status("agySandbox")}>
            <AgyModePicker
              mode={data.agyMode ?? (data.agySandboxSkipPermissions ? "skip" : "default")}
              onChange={(v) => void saver.save("agySandbox", { agyMode: v })}
            />
          </Row>
        </Card>
      )}
      <Card title="IN THE SIDEBAR">
        <Row id="foldOlder" label={S.foldOlder.label} help={S.foldOlder.help} scope="browser" status={local.status("foldOlder")}>
          <div className={track}>
            {(Object.keys(FOLD_OLDER) as FoldOlder[]).map((v) => (
              <button key={v} id={`settings-fold-older-${v}`} type="button" aria-pressed={v === foldOlder} className={seg(v === foldOlder)}
                onClick={() => {
                  setFoldOlder(v);
                  local.mark("foldOlder", { state: "saved" });
                }}>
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

// shown at once, then saved; the saved settings come back on the next load
const REMOTE_CONTROL: [RemoteControl, string][] = [["off", "Nothing"], ["observe", "Watch"], ["control", "Control"]];

function RemoteCard({ data, saver }: { data: NonNullable<PageProps["data"]>; saver: PageProps["saver"] }) {
  const [control, setControl] = useState(data.remoteControl ?? "off");
  const [sandbox, setSandbox] = useState(!!data.remoteSandbox);
  return (
    <Card title="REMOTE">
      <Row id="remoteControl" label={S.remoteControl.label} help={S.remoteControl.help} scope="machine" status={saver.status("remoteControl")}>
        <RemoteControlChoice value={control}
          onChange={(remoteControl) => (setControl(remoteControl), void saver.save("remoteControl", { remoteControl }))} />
      </Row>
      {control === "control" && (
        <>
          <Row id="remoteRoots" label={S.remoteRoots.label} help={S.remoteRoots.help} scope="machine" status={saver.status("remoteRoots")} wide>
            <PathList name="remote-root" saved={data.remoteAllowedRoots ?? []} placeholder="~/Projects" addLabel="＋ Add folder" suggest
              onCommit={(remoteAllowedRoots) => void saver.save("remoteRoots", { remoteAllowedRoots })} />
          </Row>
          <Row id="remoteSandbox" label={S.remoteSandbox.label} help={S.remoteSandbox.help} scope="machine" status={saver.status("remoteSandbox")}>
            <Toggle id="settings-remote-sandbox" on={sandbox}
              onChange={(remoteSandbox) => (setSandbox(remoteSandbox), void saver.save("remoteSandbox", { remoteSandbox }))} />
          </Row>
        </>
      )}
    </Card>
  );
}

function RemoteControlChoice({ value, onChange }: { value: RemoteControl; onChange: (v: RemoteControl) => void }) {
  const [current, setCurrent] = useState(value);
  return (
    <div className={track}>
      {REMOTE_CONTROL.map(([v, name]) => (
        <button key={v} id={`settings-remote-control-${v}`} type="button" aria-pressed={v === current} className={seg(v === current)}
          onClick={() => (setCurrent(v), onChange(v))}>{name}</button>
      ))}
    </div>
  );
}

const AGY_MODES: [import("../api").AgyMode, string, string][] = [
  ["default", "Default", "agy (no extra flags)"],
  ["auto", "Sandbox + auto", "agy --sandbox --mode auto"],
  ["skip", "Sandbox + skip", "agy --sandbox --dangerously-skip-permissions"],
];

function AgyModePicker({ mode, onChange }: { mode: import("../api").AgyMode; onChange: (v: import("../api").AgyMode) => void }) {
  const [value, setValue] = useState(mode);
  useEffect(() => setValue(mode), [mode]);
  return (
    <div className={track}>
      {AGY_MODES.map(([v, label, hint]) => (
        <button key={v} id={`settings-agy-mode-${v}`} type="button" title={hint} aria-pressed={v === value} className={seg(v === value)}
          onClick={() => (setValue(v), onChange(v))}>
          {label}
        </button>
      ))}
    </div>
  );
}

// connecting tests the hub first, then saves and syncs: a half-typed address is never saved
function HubPage({ data, setData, saver, refresh }: { data: Config; setData: (d: Config) => void; saver: Saver; refresh: () => void }) {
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
      void syncNow().then(refresh).catch(() => {});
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
            id="settings-hub-url"
            className={`${pill} w-72 font-mono text-[11.5px]`}
            aria-label="Hub address"
            placeholder="https://192.168.1.x:8443"
            value={url}
            onChange={(e) => {
              setUrl(e.target.value);
              setState({ s: "idle" });
            }}
          />
        </Row>
        <Row id="hubToken" label={S.hubToken.label} help={S.hubToken.help} scope="machine">
          <input
            id="settings-hub-token"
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
        <div className="flex min-w-0 flex-row items-center gap-2 px-4 py-2.5">
          {state.s === "ok" && <span id="settings-hub-test-result" className="text-[11.5px] text-active">✓ connected{state.tls ? " · TLS" : " · no TLS!"}</span>}
          {state.s === "fail" && <span id="settings-hub-test-result" className="min-w-0 truncate text-[11.5px] text-blocked" title={state.error}>✕ {state.error}</span>}
          <span className="flex-1" />
          {data.hubSource === "settings" && !changed && <button type="button" className={button} onClick={() => void disconnect()}>Disconnect</button>}
          <button
            id="settings-hub-connect"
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

function ExplorePage({ data, saver }: { data: Config; saver: Saver }) {
  return (
    <SettingsPage
      title="Explore folders"
      lede={`Folders scanned 4 levels deep for \`.html\` reports, searchable in Explore beside published ones. A folder saves when you leave its field.${
        data.source === "env" && data.paths.length > 0 ? " Now coming from TRACKER_REPORT_PATHS: a folder saved here takes over." : ""
      }`}
    >
      <Card>
        <Row id="reports" label={S.reports.label} scope="machine" status={saver.status("reports")} wide>
          <PathList
            name="report"
            saved={data.source === "env" ? [] : data.paths}
            placeholder="~/Projects or /absolute/path"
            addLabel="＋ Add folder"
            suggest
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
          help="A folder name (htmlcov) ignores it anywhere; a path (~/Projects/x/devops) ignores that subtree; globs work too (~/Projects/**/coverage). node_modules, .git, dist… are always ignored."
        >
          <PathList
            name="ignore"
            saved={data.ignore ?? []}
            placeholder="externals, or ~/path/to/skip"
            addLabel="＋ Add ignore"
            suggest
            onCommit={(ignorePaths) => void saver.save("ignore", { ignorePaths })}
          />
        </Row>
      </Card>
    </SettingsPage>
  );
}

function EmbedsPage({ data, saver }: { data: Config; saver: Saver }) {
  return (
    <SettingsPage title="Embeds" lede="Hosts whose `https` pages an `embed` block may show in an iframe. None means embeds are off.">
      <Card>
        <Row id="embedHosts" label={S.embedHosts.label} help="A host name, like grafana.example.com." scope="machine" status={saver.status("embedHosts")} wide>
          <PathList
            name="embed"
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

const elapsed = (secs: number) => secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, "0")}s`;

function RebuildProgress({ building }: { building: NonNullable<UpdateInfo["building"]> }) {
  const last = building.lastSecs ?? null;
  const left = last ? last - building.elapsedSecs : null;
  return (
    <div className="flex min-w-0 flex-col gap-0.5 text-[11px]">
      <span className="text-ink-soft">
        {building.phase}… <span className="text-ink-muted">{elapsed(building.elapsedSecs)}</span>
        {left !== null && <span className="text-ink-muted">{left > 0 ? ` · about ${elapsed(left)} left` : " · longer than last time"}</span>}
      </span>
      {last && (
        <span className="h-1 overflow-hidden rounded-full bg-well">
          <span className="block h-full rounded-full bg-copper" style={{ width: `${Math.min(97, (building.elapsedSecs / last) * 100)}%` }} />
        </span>
      )}
      {building.line && <span className="truncate font-mono text-[10.5px] text-ink-muted">{building.line}</span>}
    </div>
  );
}

function AboutPage({ status, onOpenDiagnostics }: { status?: AppStatus | null; onOpenDiagnostics: () => void }) {
  const demoAvailable = useDemoAvailable();
  const configFile = useRef<HostRef>(null);
  const [cfgMsg, setCfgMsg] = useState<string | null>(null);
  const [cfgErr, setCfgErr] = useState<string | null>(null);
  const [cfgWarnings, setCfgWarnings] = useState<string[]>([]);
  const onExport = () => {
    setCfgErr(null);
    setCfgWarnings([]);
    void downloadConfig("trame-config.json").then(
      (saved) => saved && setCfgMsg("Exported config (no secrets)."),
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
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [updateError, setUpdateError] = useState("");
  const [updState, setUpdState] = useState<"idle" | "busy" | "done">("idle");
  const adopt = (info: UpdateInfo) => {
    setUpdate(info);
    if (info.applied) setUpdState("done");
  };
  // re-check on open, and on demand
  const checkNow = () => {
    setChecking(true);
    setUpdateError("");
    getUpdate(true).then((info) => {
      if (!info.current) throw new Error("Could not check for updates");
      adopt(info);
    }).catch((error) => setUpdateError(String(error))).finally(() => setChecking(false));
  };
  useEffect(checkNow, []);
  useEffect(() => {
    if (updState !== "busy" && !update?.building) return;
    const timer = setInterval(() => void getUpdate().then(adopt).catch(() => {}), 2000);
    return () => clearInterval(timer);
  }, [updState, update?.building]);
  function onUpdate() {
    if (!update || update.building) return;
    if (!update.canSelfUpdate) return void openInBrowser(update.releaseUrl);
    if (updState !== "idle") return;
    setUpdState("busy");
    setUpdateError("");
    void applyUpdate().then((result) => {
      setUpdState(result.ok ? "done" : "idle");
      setUpdateError(result.error ?? "");
    }).catch(() => setUpdState("idle"));
  }
  const restartBtn = (
    <button type="button" className="rounded-md bg-copper px-2.5 py-1 text-[11.5px] font-medium text-copper-ink hover:brightness-110" onClick={() => void restartApp().catch(() => {})}>
      ✓ {update && updateLabel(update)} ready — restart
    </button>
  );
  const link = "text-[11px] text-ink-muted underline decoration-chipline underline-offset-2 hover:text-ink-soft disabled:no-underline disabled:opacity-60";
  return (
    <SettingsPage title="About Trame">
      <Card>
        <Row
          id="version"
          label={`Trame v${update?.current ?? status?.version ?? "…"}`}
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
          <button id="settings-whats-new" type="button" className={link} onClick={openWhatsNew}>what's new</button>
          {update?.available && <button type="button" className={link} onClick={() => void openInBrowser(update.releaseUrl)}>release notes</button>}
          {update && !update.available && !update.applied && !update.off && (
            <button id="settings-update-check" type="button" disabled={checking} onClick={checkNow} className={link}>{checking ? "checking…" : "check now"}</button>
          )}
          {update?.available && updState !== "done" && (
            <button
              id="settings-update-now"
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
        {updateError && <span role="alert" className="px-4 py-2 text-[11.5px] text-blocked">{updateError}</span>}
        <Row id="config" label={S.config.label} help={S.config.help}>
          <div className="flex flex-row items-center gap-1.5">
            <button
              id="settings-config-export"
              type="button"
              className="rounded-md border border-chipline px-2.5 py-1 text-[11.5px] text-ink-muted hover:text-ink-soft"
              onClick={onExport}
            >
              Export config
            </button>
            <button
              id="settings-config-import"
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
        {cfgMsg && <span className="px-4 py-2 text-[11.5px] text-ink-soft">{cfgMsg}</span>}
        {cfgWarnings.map((w) => <span key={w} className="px-4 py-1 text-[11px] text-ink-muted">Warning: {w}</span>)}
        {cfgErr && <span role="alert" className="px-4 py-2 text-[11.5px] text-blocked">{cfgErr}</span>}
        <Row id="diagnostics" label={S.diagnostics.label} help={S.diagnostics.help}>
          <button
            id="settings-open-diagnostics"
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

// a list of folders or hosts; each entry commits when its field is left
function PathList({ name, saved, placeholder, addLabel, suggest = false, onCommit }: {
  name: string;
  saved: string[];
  placeholder: string;
  addLabel: string;
  suggest?: boolean;
  onCommit: (items: string[]) => void;
}) {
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
          id={`settings-${name}-entry-${i}`}
          value={p}
          placeholder={placeholder}
          suggest={suggest}
          autoFocus={i === items.length - 1 && p === "" && items.length > 1}
          onChange={(v) => setItems(items.map((x, j) => j === i ? v : x))}
          onCommit={(v) => commit(items.map((x, j) => j === i ? v : x))}
          onRemove={() => {
            const next = items.filter((_, j) => j !== i);
            setItems(next.length ? next : [""]);
            commit(next);
          }}
        />
      ))}
      <button id={`settings-${name}-add`} type="button" className="w-fit rounded-md px-1 py-0.5 text-[11.5px] text-ink-muted hover:text-ink-soft"
        onClick={() => setItems([...items, ""])}>
        {addLabel}
      </button>
    </div>
  );
}

// One list entry with optional directory autocomplete: typing fetches sub-dir suggestions
// (debounced), ↑/↓ to move, Enter to accept, Esc to dismiss, click to pick. Leaving it commits the list.
function PathRow({ id, value, placeholder, autoFocus, suggest, onChange, onCommit, onRemove }: {
  id: string;
  value: string;
  placeholder: string;
  autoFocus: boolean;
  suggest: boolean;
  onChange: (v: string) => void;
  onCommit: (v: string) => void;
  onRemove: () => void;
}) {
  const [focused, setFocused] = useState(false);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [index, setIndex] = useState(0);
  useEffect(() => {
    setSuggestions([]);
    setIndex(0);
    if (!suggest || !focused || !value.trim()) return;
    let active = true;
    const timeout = setTimeout(() => {
      void completePath(value).then((dirs) => { if (active) setSuggestions(dirs.filter((dir) => dir !== value).slice(0, 8)); });
    }, 120);
    return () => { active = false; clearTimeout(timeout); };
  }, [suggest, focused, value]);
  function choose(dir: string) {
    onChange(dir);
    onCommit(dir);
    setFocused(false);
  }
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-row items-center gap-1.5">
        <input
          id={id}
          className={`${pill} min-w-0 flex-1`}
          value={value}
          placeholder={placeholder}
          autoFocus={autoFocus}
          onFocus={() => setFocused(true)}
          onBlur={() => onCommit(value)}
          onChange={(event) => { setFocused(true); onChange(event.target.value); }}
          onKeyDown={(event) => {
            if (!suggestions.length) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const delta = event.key === "ArrowDown" ? 1 : -1;
              setIndex((previous) => (previous + delta + suggestions.length) % suggestions.length);
            } else if (event.key === "Escape") {
              event.preventDefault();
              setFocused(false);
            } else if (event.key === "Enter" && !event.ctrlKey && !event.metaKey) {
              event.preventDefault();
              choose(suggestions[index]);
            }
          }}
        />
        <IconButton tone="danger" title="Remove entry" onClick={onRemove}>×</IconButton>
      </div>
      {suggestions.length > 0 && (
        <div className="flex flex-col rounded-md border border-line bg-panel p-1">
          {suggestions.map((dir, i) => (
            <button type="button" key={dir} onClick={() => choose(dir)}
              className={`rounded px-2 py-1 text-left font-mono text-[11px] ${i === index ? "bg-hover text-ink" : "text-ink-muted hover:bg-hover"}`}>{dir}</button>
          ))}
        </div>
      )}
    </div>
  );
}
