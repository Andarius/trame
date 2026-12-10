import { useMemo } from "react";
import type { BoardData } from "../api";
import { useCardFaces } from "../plugins/card-faces";
import { filterSessions, queryValues } from "../query";
import { BOARD_KEY, loadBoardPreferences } from "../sessions/Board";
import { SessionBar } from "../sessions/SessionBar";
import { useConfirmation } from "../screens/controls";
import { resumeInTerminals } from "../term/resume-cards";
import { useStored } from "./stored";

/** The Sessions query bar shared by Graph and Timeline: the same query as the board, and the filtered board. */
export function useSessionFilter(board: BoardData, onOpenTerminals?: (id: string) => void) {
  const faces = useCardFaces();
  const resume = useConfirmation();
  const [, setPrefs] = useStored(BOARD_KEY, loadBoardPreferences());
  const prefs = loadBoardPreferences();
  const filtered = useMemo(() => {
    try {
      return { sessions: filterSessions(board.sessions, board, prefs.query, faces), error: null as string | null };
    } catch (e) {
      return { sessions: board.sessions, error: e instanceof Error ? e.message : String(e) };
    }
  }, [board, prefs.query, faces]);
  const patch = (next: Partial<typeof prefs>) => setPrefs({ ...prefs, ...next });
  const bar = (refresh: () => void) => (
    <>
    <SessionBar
      query={prefs.query}
      onQuery={(query) => patch({ query })}
      queryError={filtered.error}
      values={queryValues(board, faces)}
      sort={prefs.sort}
      onSort={(sort) => patch({ sort })}
      group={prefs.group}
      onGroup={(group) => patch({ group })}
      compact={prefs.compact}
      onCompact={() => patch({ compact: !prefs.compact })}
      hideEmpty={prefs.hideEmpty}
      onHideEmpty={() => patch({ hideEmpty: !prefs.hideEmpty })}
      statuses={board.statuses}
      onStatusesChanged={refresh}
      onView={({ q, group }) => patch({ query: q, group })}
      onResumeAll={async () => {
        const cards = filtered.sessions;
        if (!cards.length || !(await resume.confirm(`Resume ${cards.length} sessions, each in a Trame terminal?`, "Resume"))) return;
        const failed = await resumeInTerminals(cards);
        const first = cards.find((card) => !failed.some((entry) => entry.id === card.id));
        if (first) onOpenTerminals?.(first.id);
        if (failed.length) await resume.confirm(`Not resumable on this machine: ${failed.map((card) => card.title).join(", ")}`, "OK");
      }}
      count={(q) => {
        try { return filterSessions(board.sessions, board, q, faces).length; } catch { return 0; }
      }}
    />
    {resume.overlay}
    </>
  );
  return { board: { ...board, sessions: filtered.sessions }, bar };
}
