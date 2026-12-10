import { useState } from "react";
import type { BoardData } from "../api";
import { Footer, Modal, Select, STORY_PLACEHOLDER, input, label, pill } from "./modal-ui";
import { ancestry, pagesById } from "../tree";
import { StatusDot } from "../term/controls";

type Create<T> = { onClose: () => void; onCreate: (value: T) => void | Promise<void> };

function useCreate<T>(onCreate: Create<T>["onCreate"]) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function create(value: T) {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      await onCreate(value);
    } catch (error) {
      setError(String(error));
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, create };
}
const projects = (board: BoardData) => board.projects.map((p) => ({ value: p.name, label: p.name }));
const NEW_STORY = "__new__";

export function NewSessionModal({ board, project, onClose, onCreate }: Create<Record<string, unknown>> & {
  board: BoardData;
  project?: string | null;
}) {
  const [title, setTitle] = useState("");
  const [status, setStatus] = useState(board.statuses[0]?.key ?? "active");
  const [client, setClient] = useState(board.projects.find((p) => p.id === project)?.name ?? board.projects[0]?.name ?? "");
  const [story, setStory] = useState("");
  const [newStory, setNewStory] = useState("");
  const [branch, setBranch] = useState("");
  const [nextStep, setNextStep] = useState("");
  const { busy, error, create } = useCreate(onCreate);
  const invalid = !title.trim() || (story === NEW_STORY && !newStory.trim());
  function submit() {
    if (invalid) return;
    void create({
      title: title.trim(), status, client: client || undefined,
      ...(story === NEW_STORY ? { story: newStory.trim() } : { page_id: story || undefined }),
      branch: branch.trim() || undefined, next_step: nextStep.trim() || undefined,
    });
  }
  const pages = pagesById(board.pages);
  const titles = new Map<string, number>();
  for (const page of board.pages) titles.set(page.title, (titles.get(page.title) ?? 0) + 1);
  const stories = board.stories.filter((s) => s.status !== "archived").map((s) => {
    const page = pages.get(s.id);
    const title = page?.title ?? s.title;
    const parent = page?.parent_id ? pages.get(page.parent_id) : undefined;
    const project = [...ancestry(page, pages)].find((p) => p.kind === "project");
    return { value: s.id, label: (titles.get(title) ?? 0) > 1 && parent ? `${title} · ${parent.title}` : title, icon: "◇", chip: project?.title };
  });
  return (
    <Modal id="new-session-dialog" onClose={onClose} onSubmit={submit} busy={busy}>
      <span className={label}>NEW SESSION</span>
      <input id="new-session-title" autoFocus aria-label="Session title" className={`${input} text-base font-semibold`} placeholder="repo — short topic" value={title}
        onChange={(event) => setTitle(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") submit(); }} />
      <div className="flex flex-row flex-wrap items-center gap-2">
        <span className="flex flex-row items-center gap-1.5 rounded-md border border-chipline pl-2">
          <StatusDot status={status} size={7} />
          <Select id="new-session-status" value={status} className="min-h-7 px-1 py-1 text-xs text-ink-soft" options={board.statuses.map((s) => ({ value: s.key, label: s.label }))} onChange={setStatus} />
        </span>
        <Select value={client} options={projects(board)} onChange={setClient} />
        <Select id="new-session-story" value={story} options={[{ value: "", label: "no story", icon: "◇" }, ...stories, { value: NEW_STORY, label: "＋ new story…" }]} onChange={setStory} />
        <input className={`${pill} w-32`} aria-label="Branch" placeholder="⎇ branch" value={branch} onChange={(event) => setBranch(event.target.value)} />
      </div>
      {story === NEW_STORY && <input autoFocus className={pill} aria-label="New story title" placeholder="new story title (created on save)" value={newStory} onChange={(event) => setNewStory(event.target.value)} />}
      <div className="flex flex-row items-center gap-2 text-xs">
        <span className="text-ink-soft">→</span>
        <input className={input} aria-label="Next step" placeholder="next step (imperative, one line)" value={nextStep} onChange={(event) => setNextStep(event.target.value)} />
      </div>
      {error && <span className="text-xs text-blocked">{error}</span>}
      <Footer hint="/project:track fills all of this automatically from a repo" action={busy ? "Creating…" : "Create session"} onClose={onClose} onSubmit={submit} disabled={invalid} busy={busy} />
    </Modal>
  );
}

export function NewUdbModal({ onClose, onCreate }: Create<string>) {
  const [name, setName] = useState("");
  const { busy, error, create } = useCreate(onCreate);
  const submit = () => { if (name.trim()) void create(name.trim()); };
  return (
    <Modal id="new-database-dialog" width={440} onClose={onClose} onSubmit={submit} busy={busy}>
      <span className={label}>NEW DATABASE</span>
      <input id="new-database-name" autoFocus aria-label="Database name" className={`${input} text-base font-semibold`} placeholder="e.g. Benchmarks, Metrics log…" value={name}
        onChange={(event) => setName(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") submit(); }} />
      {error && <span className="text-xs text-blocked">{error}</span>}
      <Footer hint="columns are added from the table’s “+” header cell" action={busy ? "Creating…" : "Create database"} onClose={onClose} onSubmit={submit} disabled={!name.trim()} busy={busy} />
    </Modal>
  );
}

export function NewStoryModal({ board, onClose, onCreate }: Create<Record<string, unknown>> & { board: BoardData }) {
  const [title, setTitle] = useState("");
  const [client, setClient] = useState(board.projects[0]?.name ?? "");
  const [brief, setBrief] = useState("");
  const { busy, error, create } = useCreate(onCreate);
  const submit = () => { if (title.trim()) void create({ title: title.trim(), client: client || undefined, brief }); };
  return (
    <Modal id="new-story-dialog" width={620} onClose={onClose} onSubmit={submit} busy={busy}>
      <span className={label}>NEW PROJECT</span>
      <input autoFocus aria-label="Project title" className={`${input} text-base font-semibold`} placeholder="What are we trying to achieve?" value={title}
        onChange={(event) => setTitle(event.target.value)} />
      <Select value={client} className={`${pill} w-56`} options={projects(board)} onChange={setClient} />
      <textarea aria-label="Brief" className={`${input} min-h-[160px] text-sm`} placeholder={STORY_PLACEHOLDER} value={brief} onChange={(event) => setBrief(event.target.value)} />
      {error && <span className="text-xs text-blocked">{error}</span>}
      <Footer hint="projects are also created automatically by /project:track" action={busy ? "Creating…" : "Create project"} onClose={onClose} onSubmit={submit} disabled={!title.trim()} busy={busy} />
    </Modal>
  );
}
