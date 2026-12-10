// Adapted from Trame app/web/src/sessions/ClientView.tsx (licenses/trame-MIT.txt).
import { useState } from "react";
import { updatePage, type BoardData, type Session, type StatusDef } from "../api";
import { clientColor } from "../components/client-color";
import { Modal, primary, secondary } from "../modals/modal-ui";
import { StaleChip, TagChips } from "./session-chips";
import { EmptyState, EntityIcon, SECTION_LABEL } from "../screens/controls";
import { inSubtree, pagesById, projectOf, storyOf } from "../tree";
import { IconField } from "../udb/PropertyEditor";

// "repo — title" cards show the repo as a chip, like the web client view
function ClientSessionRow({ session, status, onOpen }: { session: Session; status?: StatusDef; onOpen: () => void }) {
  const repoMatch = /^([\w.-]+) — (.+)$/.exec(session.title);
  const repo = repoMatch && !/^[A-Z]+-\d+$/.test(repoMatch[1]) ? repoMatch[1] : null;
  const title = repo ? repoMatch?.[2] : session.title;
  const done = status?.terminal ?? false;
  return (
    <button className="flex min-w-0 shrink-0 flex-row items-center gap-2 rounded px-1 py-1 text-left hover:bg-hover" onClick={onOpen}>
      <span className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ backgroundColor: status?.color ?? "#8a91a0" }} />
      {repo && <span className="shrink-0 rounded bg-card px-1 font-mono text-[10px] text-ink-muted">{repo}</span>}
      <span className={`min-w-0 text-xs font-medium ${done ? "text-ink-muted" : ""}`}>{title}</span>
      {session.branch && <span className="shrink-0 text-[10.5px] text-ink-muted">{session.branch}</span>}
      <TagChips keys={session.tags} />
      <span className="min-w-0 flex-1" />
      {!done && <StaleChip sessionId={session.id} prUrl={session.pr_url} />}
      <span className="shrink-0 text-[10px] text-ink-muted/70">{status?.label ?? session.status}</span>
    </button>
  );
}

export function ClientView({
  board,
  id,
  onPage,
  onSession,
  refresh,
}: {
  board: BoardData;
  id: string;
  onPage: (id: string) => void;
  onSession: (id: string) => void;
  refresh: () => void;
}) {
  const [icon, setIcon] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const client = board.projects.find((project) => project.id === id);
  if (!client) return <EmptyState page>Client not found.</EmptyState>;
  const pages = pagesById(board.pages);
  const stories = board.stories.filter((story) => story.client_id === id);
  const storyIds = new Set(stories.map((story) => story.id));
  const mine = board.sessions.filter((session) => projectOf(session, pages) === id);
  const loose = mine.filter((session) => !storyIds.has(storyOf(session, pages)?.id ?? ""));
  const statuses = new Map(board.statuses.map((status) => [status.key, status]));
  const render = (session: Session) => (
    <ClientSessionRow
      key={session.id}
      session={session}
      status={statuses.get(session.status)}
      onOpen={() => onSession(session.id)}
    />
  );

  async function save() {
    if (busy || icon === null) return;
    setBusy(true);
    try {
      await updatePage(id, { icon: icon || null });
      setIcon(null);
      refresh();
    } catch (error) {
      setError(String(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div id="client-view" className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-6">
      <div className="flex flex-row items-center gap-2.5">
        <button
          className="flex h-10 w-10 items-center justify-center rounded-md hover:bg-hover"
          aria-label="Set logo"
          onClick={() => {
            setError("");
            setIcon(client.icon ?? "");
          }}
        >
          {client.icon ? <EntityIcon icon={client.icon} size={30} /> : <span className="h-3 w-3 rounded-sm" style={{ backgroundColor: clientColor(client.name, client.color) }} />}
        </button>
        <span className="text-xl font-semibold" style={{ color: clientColor(client.name, client.color) }}>
          {client.name}
        </span>
        <span className="text-xs text-ink-muted">
          {stories.length} {stories.length === 1 ? "story" : "stories"} · {mine.length}{" "}
          {mine.length === 1 ? "session" : "sessions"}
        </span>
      </div>
      <div className="flex flex-col gap-3">
        <span className={SECTION_LABEL}>STORIES</span>
        {!stories.length && <span className="text-xs text-ink-muted">No stories yet.</span>}
        {stories.map((story) => {
          const sessions = mine.filter((session) => inSubtree(session, story.id, pages));
          const done = sessions.filter((session) => statuses.get(session.status)?.terminal).length;
          return (
            <div key={story.id} className="flex shrink-0 flex-col gap-1 rounded-lg border border-line bg-well p-3">
              <button className="flex flex-row items-center gap-2 text-left" onClick={() => onPage(story.id)}>
                <span className="text-[13px] text-copper">◎</span>
                <span className="flex-1 text-[13px] font-semibold text-ink">{story.title}</span>
                {!!sessions.length && (
                  <span className="text-xs text-ink-muted">
                    {done} / {sessions.length} done
                  </span>
                )}
              </button>
              {sessions.map(render)}
            </div>
          );
        })}
      </div>
      {!!loose.length && (
        <div className="flex flex-col gap-1">
          <span className={SECTION_LABEL}>OTHER SESSIONS</span>
          {loose.map(render)}
        </div>
      )}
      {icon !== null && (
        <Modal width={380} busy={busy} onClose={() => setIcon(null)} onSubmit={() => void save()}>
          <IconField value={icon} onChange={setIcon} />
          {error && <span className="text-xs text-blocked">{error}</span>}
          <div className="flex flex-row justify-end gap-2">
            <button className={secondary} disabled={busy} onClick={() => setIcon(null)}>
              Cancel
            </button>
            <button className={primary} disabled={busy} onClick={() => void save()}>
              Save
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
