// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { type ReactNode, useEffect, useState } from "react";
import { Footer, Modal } from "../modals/modal-ui";
import { AgentIcon, SECTION_LABEL } from "../term/controls";
import { useFleet } from "../term/fleet";
import { chipClass, NOT_CONTROLLED } from "../term/RemoteStart";
import { DeviceIcon } from "../ui/icons";
import { callOffMove, previewMove, PROVIDER_LABEL, type RunState, startMove } from "./agent-run";
import { commitsLine, filesLine, type MovePreview, refusal, type RunMove } from "./move";

const said = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Picks the machine a run goes on with, and shows what travels there.
export function MoveDialog({ runId, state, onClose }: { runId: string; state: RunState; onClose: () => void }) {
  const fleet = useFleet();
  const able = fleet.filter((d) => d.control === "control").map((d) => d.device).join("\n");
  const [previews, setPreviews] = useState<Record<string, MovePreview>>({});
  const [picked, setPicked] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    for (const node of able ? able.split("\n") : []) {
      void previewMove(node, runId)
        .catch((e): MovePreview => ({ here: { error: said(e) } }))
        .then((p) => active && setPreviews((all) => ({ ...all, [node]: p })));
    }
    return () => { active = false; };
  }, [able, runId]);
  const takes = (node: string) => !!previews[node]?.there && !refusal(previews[node].there);
  const device = fleet.find((d) => d.device === picked) ?? fleet.find((d) => takes(d.device)) ?? null;
  const here = Object.values(previews)[0]?.here;
  const stuck = refusal(here);
  const working = state.status !== "ready" && state.status !== "stopped" && state.status !== "failed";
  const talk = state.items.filter((i) => i.kind === "user" || i.kind === "assistant").length;
  const submit = async () => {
    if (!device || stuck || busy) return;
    setBusy(true);
    setError(null);
    try {
      await startMove(device.device, runId, { label: device.label, text: text.trim() });
      onClose();
    } catch (e) {
      setError(said(e));
      setBusy(false);
    }
  };
  const line = (label: string, value: ReactNode) => (
    <div className="flex flex-row items-center gap-3 text-[12px]">
      <span className="flex-1 text-ink-muted">{label}</span>
      <span className="text-ink-soft">{value}</span>
    </div>
  );
  return (
    <Modal id="move-run-dialog" width={520} onClose={onClose} onSubmit={() => void submit()} busy={busy}>
      <div className="text-[15px] font-semibold text-ink">Continue on another machine</div>
      <div className="flex flex-col gap-1.5">
        <div className={SECTION_LABEL}>ON</div>
        <div className="flex flex-row flex-wrap gap-1.5">
          {fleet.map((d) => {
            const off = d.control === "control" ? null : NOT_CONTROLLED[d.control ?? "off"];
            const why = off ? off : !previews[d.device] ? "asking…" : refusal(previews[d.device].there);
            return (
              <button key={d.device} id={`move-to-${d.device}`} type="button" aria-pressed={d === device} disabled={!takes(d.device)}
                title={off ? `Allow Control on ${d.label}: Settings › Agents › Remote` : undefined}
                className={chipClass(d === device)} onClick={() => setPicked(d.device)}>
                <DeviceIcon kind={d.kind} size={14} />
                {d.label}
                {why && <span className="text-[11px] text-ink-faint">{why}</span>}
              </button>
            );
          })}
        </div>
        {!able && (
          <span className="text-[11.5px] text-ink-muted">
            No machine can take it now. On the other one, choose Control in Settings › Agents › Remote, and leave Trame running.
          </span>
        )}
      </div>
      {here && !stuck && "commits" in here && (
        <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-well px-3 py-2">
          {line("Conversation", (
            <span className="flex flex-row items-center gap-1.5">
              <AgentIcon a={{ harness: state.provider ?? "claude", icon: null }} />
              {`${PROVIDER_LABEL[state.provider ?? "claude"]} · ${talk}${state.droppedItems ? "+" : ""} messages`}
            </span>
          ))}
          {line("Commits not pushed", commitsLine(here))}
          {line("Uncommitted", filesLine(here))}
        </div>
      )}
      {device && !stuck && (
        <>
          <div className="flex flex-col gap-1.5">
            <div className={SECTION_LABEL}>THEN SAY</div>
            <input id="move-run-text" autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder="optional: what to do next there"
              aria-label="What to tell the agent once it is there"
              className="rounded-md border border-line bg-transparent px-2 py-1 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-copper/50" />
          </div>
          <span className="text-[11.5px] leading-snug text-ink-muted">
            {`Goes to a new worktree on ${device.label} through your hub. Nothing is pushed, and this folder stays as it is. Ignored files, such as .env, don't travel.`}
          </span>
        </>
      )}
      {(error ?? stuck) && <span className="text-[11.5px] text-blocked">{error ?? stuck}</span>}
      <Footer id="move-run-submit" busy={busy} disabled={!device || !!stuck} onClose={onClose} onSubmit={() => void submit()}
        hint={working ? "The agent is working: it moves when this turn ends." : undefined}
        action={device ? `Continue on ${device.label}` : "Continue"} />
    </Modal>
  );
}

// How far a move is, above the run it concerns, with what can be done about it.
export function MoveBanner({ runId, move, onOpen, onResume, onError }: {
  runId: string;
  move: RunMove;
  onOpen?: (run: string) => void;
  onResume: () => void;
  onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const { label: on, phase, runId: there } = move;
  const act = (work: () => Promise<unknown>) => {
    setBusy(true);
    void work().catch((e) => onError(said(e))).finally(() => setBusy(false));
  };
  const TEXT: Record<RunMove["phase"], string> = {
    waiting: `The agent is working. It moves to ${on} when this turn ends: keep this computer awake until then.`,
    sending: `Moving to ${on}: sending the conversation and the work in this folder…`,
    starting: `Moving to ${on}: starting the agent there…`,
    moved: `This run continues on ${on}. Its folder and changes are untouched here.`,
    unsure: `${on} stopped answering. The run may already be going there, so it is stopped here.`,
    failed: `Not moved to ${on}: ${move.error ?? "it didn't work"}.`,
  };
  const button = (id: string, label: string, run: () => void, main = false, title?: string) => (
    <button type="button" id={id} title={title} disabled={busy} className={`shrink-0 hover:text-ink disabled:opacity-50 ${main ? "text-copper" : "text-ink-muted"}`} onClick={run}>{label}</button>
  );
  return (
    <div id="agent-move-banner" className={`flex shrink-0 flex-row items-center gap-3 border-b px-6 py-1.5 text-[12px] ${
      phase === "failed" ? "border-blocked/40 bg-blocked/10 text-blocked" : "border-line bg-wait/10 text-ink-soft"
    }`}>
      <span className="min-w-0 flex-1">{TEXT[phase]}</span>
      {phase === "waiting" && button("agent-move-stay", "Stay here", () => act(() => callOffMove(move.to, runId)), true)}
      {phase === "moved" && there && onOpen && button("agent-move-open", `Open on ${on}`, () => onOpen(`${move.to}/${there}`), true)}
      {phase === "unsure" && button("agent-move-retry", "Ask again", () => act(() => startMove(move.to, runId, { label: on, text: "" })), true)}
      {phase === "moved" && button("agent-move-resume", "Resume here too", onResume, false,
        `Starts a second agent from where this one stopped. The one on ${on} keeps going, and the two conversations part ways.`)}
      {phase === "unsure" && button("agent-move-resume", "Resume here", onResume, false, `If it did start on ${on}, two agents will work on this.`)}
      {phase === "failed" && button("agent-move-dismiss", "Dismiss", () => act(() => callOffMove(move.to, runId)))}
    </div>
  );
}
