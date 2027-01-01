// A sandboxed bot's tools: the app's view of them, never their tokens.
export type BotTool = {
  name: string;
  hosts: string[];
  env: string[];
  vars: Record<string, string>;
  program: string | null;
  placeholder: string;
  token: boolean;
  problem?: string;
  unconfigured?: boolean;
};
export type ToolPreset = {
  name: string;
  hosts: string[];
  env: string[];
  server: string | null; // the variable set to `https://<first host>`
  program: string | null;
  installed: boolean;
  agent: "vibe" | "pi" | null; // the agent whose API key this is: it has no program
  mint: boolean; // Trame can create its token
};
export type ToolInput = { hosts?: string[]; env?: string[]; program?: string; secret?: string };
export type BlockedHost = { host: string; count: number };

export const MAX_TOOLS = 8;
export const MAX_HOSTS = 8;
export const TOOL_NAME = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/;
export const TOOL_VARIABLE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const HOST_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

const TITLES: Record<string, string> = {
  gh: "GitHub CLI",
  sentry: "Sentry CLI",
  gcx: "Grafana CLI",
  vibe: "Mistral API key",
  zai: "Z.AI API key",
};
export const toolTitle = (name: string) => TITLES[name] ?? name;

// The typed host fields as the hosts to save, or why they can't be; empty fields are ignored.
export function parseHosts(fields: readonly string[], required: boolean): { hosts: string[]; error: string | null } {
  const hosts = fields.map((h) => h.trim().toLowerCase()).filter(Boolean);
  const bad = hosts.find((h) => {
    const labels = h.split(".");
    return h.length > 253 || labels.length < 2 || !labels.every((l) => HOST_LABEL.test(l));
  });
  const error = bad
    ? `${bad} is not an exact host name`
    : new Set(hosts).size !== hosts.length
    ? "each host is listed once"
    : hosts.length > MAX_HOSTS
    ? `at most ${MAX_HOSTS} hosts`
    : required && !hosts.length
    ? "enter its host"
    : null;
  return { hosts, error };
}

export type ToolState = "unused" | "token" | "hosts" | "setup" | "set";
export const TOOL_STATE: Record<ToolState, { label: string; text: string; dot: string }> = {
  unused: { label: "not in use", text: "text-ink-faint", dot: "bg-chipline" },
  token: { label: "needs its token", text: "text-wait", dot: "bg-wait" },
  hosts: { label: "needs its hosts", text: "text-wait", dot: "bg-wait" },
  setup: { label: "needs setup", text: "text-wait", dot: "bg-wait" },
  set: { label: "token set", text: "text-live", dot: "bg-live" },
};
export const toolState = (tool: BotTool, sandboxed: boolean): ToolState =>
  !sandboxed ? "unused" : !tool.token ? "token" : !tool.hosts.length ? "hosts" : tool.problem ? "setup" : "set";

export function toolsChip(tools: readonly BotTool[], sandboxed: boolean): { label: string; waiting: boolean } {
  if (!sandboxed) return { label: "Tools · not in use", waiting: false };
  if (!tools.length) return { label: "Tools", waiting: false };
  return { label: `Tools · ${tools.length}`, waiting: tools.some((t) => toolState(t, true) !== "set") };
}

// the tools that need the user first, each group in its saved order
export const waitingFirst = (tools: readonly BotTool[], sandboxed: boolean): BotTool[] =>
  [...tools].sort((a, b) => Number(toolState(a, sandboxed) === "set") - Number(toolState(b, sandboxed) === "set"));
