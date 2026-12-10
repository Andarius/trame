import { useEffect, useMemo, useState } from "react";
import { getStatus, pollBoard, type AppStatus, type BoardData, type Session } from "./api";

const REFRESH_MS = 5000;
const SESSION_LIMIT = 20;
const COLUMNS_PER_PAGE = 9;
const FALLBACK_COLOR = "#8a91a0";

function useProbeData() {
  const [status, setStatus] = useState<AppStatus | null>(null);
  const [board, setBoard] = useState<BoardData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let etag: string | null = null;

    async function refresh() {
      const [statusResult, boardResult] = await Promise.allSettled([getStatus(), pollBoard(etag)]);
      if (stopped) return;

      if (statusResult.status === "fulfilled") {
        const next = statusResult.value;
        setStatus((previous) => (
          JSON.stringify(previous) === JSON.stringify(next) ? previous : next
        ));
      }
      if (boardResult.status === "fulfilled" && boardResult.value) {
        etag = boardResult.value.etag;
        setBoard(boardResult.value.data);
      }

      const failure = boardResult.status === "rejected" ? boardResult : statusResult;
      setError(failure.status === "rejected" ? String(failure.reason) : null);
      timer = setTimeout(refresh, REFRESH_MS);
    }

    void refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);

  return { status, board, error };
}

function summarizeBoard(board: BoardData | null) {
  const columns = new Map(board?.statuses.map(({ key, label, color }) => [key, { key, label, color, count: 0 }]));
  for (const { status } of board?.sessions ?? []) {
    const column = columns.get(status);
    if (column) column.count += 1;
    else columns.set(status, { key: status, label: status, color: FALLBACK_COLOR, count: 1 });
  }
  return { columns: [...columns.values()], colors: new Map([...columns].map(([key, column]) => [key, column.color])) };
}

function StatusDot({ color }: { color: string }) {
  return <div className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />;
}

function ColumnList({ columns }: { columns: ReturnType<typeof summarizeBoard>["columns"] }) {
  const [page, setPage] = useState(0);
  const lastPage = Math.max(0, Math.ceil(columns.length / COLUMNS_PER_PAGE) - 1);
  const currentPage = Math.min(page, lastPage);
  const visible = columns.slice(currentPage * COLUMNS_PER_PAGE, (currentPage + 1) * COLUMNS_PER_PAGE);

  return (
    <div className="flex w-44 shrink-0 flex-col gap-2 rounded-xl border border-line bg-panel px-4 py-3">
      <span className="text-sm font-semibold text-ink">Columns</span>
      <div className="flex flex-col">
        {visible.map((column) => (
          <div key={column.key} className="flex h-7 flex-row items-center gap-2 border-b border-line-soft">
            <StatusDot color={column.color} />
            <span className="min-w-0 flex-1 truncate text-sm text-ink-soft">{column.label}</span>
            <span className="shrink-0 font-mono text-xs font-medium text-ink">{column.count}</span>
          </div>
        ))}
      </div>
      {lastPage > 0 && (
        <div className="flex flex-row items-center justify-between">
          {currentPage > 0 ? (
            <button className="rounded bg-well px-2 hover:bg-tab-active" onClick={() => setPage(currentPage - 1)}>
              <span className="text-xs text-ink">Back</span>
            </button>
          ) : <div />}
          <span className="text-xs text-ink-muted">{currentPage + 1} / {lastPage + 1}</span>
          {currentPage < lastPage ? (
            <button className="rounded bg-well px-2 hover:bg-tab-active" onClick={() => setPage(currentPage + 1)}>
              <span className="text-xs text-ink">Next</span>
            </button>
          ) : <div />}
        </div>
      )}
    </div>
  );
}

function SessionList({ sessions, colors }: { sessions: Session[]; colors: Map<string, string> }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      {sessions.map((session) => (
        <div key={session.id} className="flex h-7 min-w-0 flex-row items-center gap-2 border-b border-line-soft">
          <StatusDot color={colors.get(session.status) ?? FALLBACK_COLOR} />
          <span className="min-w-0 flex-1 truncate text-sm text-ink">{session.title}</span>
        </div>
      ))}
    </div>
  );
}

export function Probe({ trace = false }: { trace?: boolean }) {
  const { status, board, error } = useProbeData();
  const { columns, colors } = useMemo(() => summarizeBoard(board), [board]);
  const sessions = board?.sessions ?? [];
  const visible = sessions.slice(0, SESSION_LIMIT);
  const connected = status && board;
  const badge = error ? "Refresh failed" : connected ? "Connected" : "Connecting";
  const badgeBackground = error ? "bg-amber-100" : connected ? "bg-chip-active-bg" : "bg-well";
  const badgeText = error ? "text-wait" : connected ? "text-live" : "text-ink-muted";

  useEffect(() => {
    if (trace && board) console.debug("probe_board", board.sessions.length);
  }, [board, trace]);

  useEffect(() => {
    if (trace && error) console.error("probe_refresh", error);
  }, [error, trace]);

  return (
    <div className="flex h-full w-full flex-col bg-canvas">
      <div className="flex flex-row items-center justify-between border-b border-line bg-sidebar px-6 py-3">
        <div className="flex flex-row items-center gap-3">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-copper">
            <span className="text-sm font-bold text-copper-ink">T</span>
          </div>
          <span className="text-base font-semibold text-ink">Trame</span>
        </div>
        <div className="flex flex-row items-center gap-3">
          <span className="font-mono text-xs text-ink-muted">{status?.version ? `trame-local v${status.version}` : "trame-local"}</span>
          <div className={`rounded-full px-3 py-1 ${badgeBackground}`}>
            <span className={`text-xs font-medium ${badgeText}`}>{badge}</span>
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-4 px-6 py-5">
        <div className="flex flex-row items-end justify-between gap-4">
          <div className="flex flex-col gap-1">
            <span className="text-2xl font-bold text-ink">Board data</span>
            <span className="text-sm text-ink-soft">
              {board ? `${sessions.length} ${sessions.length === 1 ? "session" : "sessions"} · ${columns.length} ${columns.length === 1 ? "column" : "columns"}` : "Waiting for board data…"}
            </span>
          </div>
          {status && (
            <div className="flex min-w-0 flex-row items-center gap-2">
              <span className="truncate font-mono text-xs text-ink-muted">{status.nodeId}</span>
              <span className="shrink-0 text-xs text-ink-soft">{status.demo ? "Demo workspace" : status.remote ? "Hub configured" : "Local workspace"}</span>
            </div>
          )}
        </div>

        {board && (
          <div className="flex flex-row gap-4">
            <ColumnList columns={columns} />
            <div className="flex min-w-0 flex-1 flex-col gap-2 rounded-xl border border-line bg-panel px-4 py-3">
              <div className="flex flex-row items-center justify-between gap-3">
                <span className="text-sm font-semibold text-ink">Latest sessions</span>
                <span className="text-xs text-ink-muted">{visible.length} of {sessions.length}</span>
              </div>
              {visible.length ? (
                <div className="flex flex-row gap-4">
                  <SessionList sessions={visible.slice(0, SESSION_LIMIT / 2)} colors={colors} />
                  {visible.length > SESSION_LIMIT / 2 && (
                    <SessionList sessions={visible.slice(SESSION_LIMIT / 2)} colors={colors} />
                  )}
                </div>
              ) : (
                <span className="py-2 text-sm text-ink-muted">No sessions</span>
              )}
            </div>
          </div>
        )}

        <div className="flex min-w-0 flex-row items-center justify-between gap-3">
          <span className="min-w-0 flex-1 truncate text-xs text-ink-muted">{error ?? "Automatic refresh every 5 seconds"}</span>
          {status && <span className="shrink-0 text-xs text-ink-muted">{status.lastSync ? "Hub sync recorded" : "No recorded hub sync"}</span>}
        </div>
      </div>
    </div>
  );
}
