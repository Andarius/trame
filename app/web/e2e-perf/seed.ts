import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import e2eSetup from "../e2e/global-setup";
import { RESULTS } from "./perf";
import { AGENTS, BIG_PAGE, TRANSCRIPTS, DB, PAGES, PROJECTS, ROWS, SESSIONS, STORIES, pad, rowTitle, agentLine, sessionTitle, WORKING } from "./volume";

const STATUSES = ["active", "paused", "blocked", "done"] as const;

// Seeds the large workspace once, through the public API (no bulk routes exist).
export default async function seed() {
  rmSync(RESULTS, { force: true });
  rmSync(process.env.TRAME_PERF_DIR!, { recursive: true, force: true });
  await e2eSetup();
  const base = `http://127.0.0.1:${process.env.TRAME_E2E_PORT}`;
  writeTranscripts(process.env.TRAME_E2E_DIR!);
  const api = async <T>(path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${path} → ${res.status} ${await res.text()}`);
    return await res.json() as T;
  };
  // bounded concurrency: fast, without starving the single backend
  const each = async (n: number, fn: (i: number) => Promise<unknown>) => {
    let next = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (next < n) await fn(next++);
    }));
  };
  const started = Date.now();

  await each(SESSIONS, (i) =>
    api("/api/sessions", {
      title: sessionTitle(i),
      client: `perf project ${pad(i % PROJECTS, 2)}`,
      story: `perf story ${pad(i % STORIES, 2)}`,
      status: STATUSES[i % STATUSES.length],
      branch: `feat/perf-${i}`,
      next_step: `next step for session ${i}`,
      repo_path: `/repo/perf-${i % PROJECTS}`,
      no_event: true,
    }));

  await each(PAGES, (i) => api("/api/pages", { title: `perf page ${pad(i, 3)}`, kind: "page" }));

  const { id: bigPage } = await api<{ id: string }>("/api/pages", { title: BIG_PAGE.title, kind: "page" });
  await api(`/api/pages/${bigPage}`, {
    content: Array.from({ length: BIG_PAGE.blocks }, (_, i) => ({
      id: `b${i}`,
      ...(i % 50 === 0
        ? { type: "heading", text: `section ${i / 50}` }
        : i % 7 === 0
        ? { type: "todo", text: `todo ${i}`, done: i % 2 === 0 }
        : { type: "text", text: BIG_PAGE.text(i) }),
    })),
  });

  const { id: dbId } = await api<{ id: string }>("/api/udb", { name: DB.name });
  const { properties } = await api<{ properties: { id: string; type: string }[] }>(`/api/udb/${dbId}`);
  const titleId = properties.find((p) => p.type === "title")!.id;
  const opt = (name: string) => ({ id: name, name, color: "#8b93a3" });
  const { id: statusId } = await api<{ id: string }>(`/api/udb/${dbId}/props`, {
    name: "Status",
    type: "select",
    config: { options: ["todo", "doing", "done"].map(opt) },
  });
  const { id: ownerId } = await api<{ id: string }>(`/api/udb/${dbId}/props`, { name: "Owner", type: "text" });
  const { id: scoreId } = await api<{ id: string }>(`/api/udb/${dbId}/props`, { name: "Score", type: "number" });
  await each(ROWS, (i) =>
    api(`/api/udb/${dbId}/rows`, {
      vals: {
        [titleId]: rowTitle(i),
        [statusId]: ["todo", "doing", "done"][i % 3],
        [ownerId]: `owner ${i % 17}`,
        [scoreId]: (i * 37) % 1000,
      },
    }));
  await api(`/api/udb/${dbId}`, {
    views: {
      tabs: [
        { id: "all", name: DB.views.all, config: { sorts: [], filters: [] } },
        { id: "desc", name: DB.views.desc, config: { sorts: [{ propId: titleId, dir: -1 }], filters: [] } },
      ],
      active: "all",
    },
  });
  const { token } = await api<{ token: string }>("/api/term/token");
  for (let i = 0; i < AGENTS.count; i++) {
    const res = await fetch(`${base}/api/term`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-trame-term": token },
      body: JSON.stringify({
        title: `perf agent ${pad(i, 2)}`,
        // clear-line + 256-colour runs, like an agent TUI's redraws
        command: `awk 'BEGIN { for (i = 1; i <= ${AGENTS.lines}; i++) printf "\\033[2K\\r\\033[38;5;%dm${
          agentLine(0).replace("0", "%d\\033[0m")
        }\\n", i % 200 + 16, i }'${i < AGENTS.working ? `; ${WORKING}` : ""}`,
      }),
    });
    if (!res.ok) throw new Error(`/api/term → ${res.status} ${await res.text()}`);
  }
  console.log(`perf seed: ${SESSIONS} sessions, ${PAGES} pages, ${BIG_PAGE.blocks} blocks, ${ROWS} rows, ${AGENTS.count} shells in ${
    ((Date.now() - started) / 1000).toFixed(1)
  }s`);
}

// A week of transcripts, which the Agents view's Recent list rescans on every mount.
function writeTranscripts(root: string) {
  const line = (o: Record<string, unknown>) => `${JSON.stringify(o)}\n`;
  const pad = (head: string, filler: string, tail: string) =>
    head + filler.repeat(Math.ceil(TRANSCRIPTS.bytes / filler.length)) + tail;
  const now = new Date().toISOString();
  const cwd = (i: number) => `/repo/perf-${i % TRANSCRIPTS.projects}`;
  for (let i = 0; i < TRANSCRIPTS.claude; i++) {
    const dir = `${root}/claude-projects/-repo-perf-${i % TRANSCRIPTS.projects}`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      `${dir}/${crypto.randomUUID()}.jsonl`,
      pad(
        line({ cwd: cwd(i), gitBranch: "main", timestamp: now }) +
          line({ type: "user", message: { role: "user", content: `perf transcript ${i}` } }),
        line({ type: "assistant", message: { role: "assistant", content: "x".repeat(2000) } }),
        line({ type: "ai-title", aiTitle: `perf transcript ${i}` }),
      ),
    );
  }
  const day = `${root}/codex-sessions/${now.slice(0, 10).replaceAll("-", "/")}`;
  mkdirSync(day, { recursive: true });
  for (let i = 0; i < TRANSCRIPTS.codex; i++) {
    const id = crypto.randomUUID();
    const event = (payload: Record<string, unknown>) => line({ timestamp: now, type: "event_msg", payload });
    writeFileSync(
      `${day}/rollout-${now.slice(0, 19).replaceAll(":", "-")}-${id}.jsonl`,
      pad(
        line({ timestamp: now, type: "session_meta", payload: { id, cwd: cwd(i), git: { branch: "main" }, source: "cli" } }) +
          event({ type: "user_message", message: `perf rollout ${i}`, text_elements: [] }),
        event({ type: "agent_message", message: "x".repeat(2000) }),
        "",
      ),
    );
  }
}
