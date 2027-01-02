// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { type ReactNode, useEffect, useRef, useState } from "react";
import { Footer, Modal } from "../modals/modal-ui";
import { AgentIcon, SECTION_LABEL } from "../term/controls";
import { useFleet } from "../term/fleet";
import { chipClass, NOT_CONTROLLED } from "../term/RemoteStart";
import { DeviceIcon } from "../ui/icons";
import {
  callOffBring,
  callOffMove,
  commandId,
  previewBring,
  previewMove,
  previewShellMove,
  PROVIDER_LABEL,
  remoteRun,
  type Provider,
  startBring,
  startMove,
  terminalToRun,
} from "./agent-run";
import { bringRefusal, commitsLine, destination, filesLine, type MovePreview, type Mover, moveText, refusal, type RunMove, takes, travels } from "./move";

const branchOf = ({ here }: MovePreview) => ("branch" in here ? here.branch : null);
const said = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Picks the machine a conversation goes on with, and shows what travels there; a run on another machine comes to this one.
export function MoveDialog({ mover, provider, talk, working = false, onRun, onClose }: {
  mover: Mover;
  provider: Provider;
  // how long the conversation is, when known
  talk?: string;
  working?: boolean;
  // a shell's conversation became this run, which shows how the move goes
  onRun?: (run: string) => void;
  onClose: () => void;
}) {
  const fleet = useFleet();
  const shell = "shell" in mover ? mover.shell : null;
  const session = "shell" in mover ? mover.session : null;
  const runId = "run" in mover ? mover.run : null;
  const from = runId ? remoteRun(runId) : null;
  // the run a shell's conversation became: it has left the shell, even if the move then fails
  const became = useRef<string | null>(null);
  const close = () => {
    if (became.current) onRun?.(became.current);
    onClose();
  };
  const able = from ? from.node : fleet.filter((d) => d.control === "control").map((d) => d.device).join("\n");
  const [previews, setPreviews] = useState<Record<string, MovePreview>>({});
  const [picked, setPicked] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState(0);
  // kept for a retry, which then never moves the run twice
  const [cmdId] = useState(commandId);
  useEffect(() => {
    let active = true;
    const remote = runId ? remoteRun(runId) : null;
    const local = runId ?? became.current;
    for (const node of able ? able.split("\n") : []) {
      void (remote ? previewBring(remote.node, remote.run) : local ? previewMove(node, local) : previewShellMove(node, shell!, session!))
        .catch((e): MovePreview => ({ here: { error: said(e) } }))
        .then((p) => {
          if (!active) return;
          setPreviews((all) => ({ ...all, [node]: p }));
          // the first that can take it, kept whoever answers next
          if (takes(p)) setPicked((was) => was ?? node);
        });
    }
    return () => { active = false; };
  }, [able, runId, shell, session, asked]);
  const device = from ? null : destination(fleet, previews, picked);
  const to = from ? "this computer" : device?.label;
  const ready = from ? takes(previews[from.node]) : !!device;
  const here = travels(previews, device?.device);
  const stuck = from ? bringRefusal(previews[from.node], from.node) : refusal(here);
  // what stood in the way may be gone
  const again = !busy && !ready && !!able && able.split("\n").every((node) => previews[node]);
  const askAgain = () => {
    setError(null);
    setPreviews({});
    setAsked((n) => n + 1);
  };
  // the agent leaves its terminal only for a machine that answers now
  const leaveShell = async (node: string, term: string, talk: string) => {
    const now = await previewShellMove(node, term, talk);
    setPreviews((all) => ({ ...all, [node]: now }));
    const no = refusal(now.here) ?? refusal(now.there);
    if (no) throw new Error(no);
    if (branchOf(now) !== branchOf(previews[node])) throw new Error("the folder is on another branch now: look again at what moves");
    became.current = (await terminalToRun({ term, session: talk, cwd: previews[node].cwd, wait: true })).id;
  };
  const submit = async () => {
    if (!ready || stuck || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (from) await startBring(from.node, from.run, { cmdId, text: text.trim() });
      else if (device) {
        if (!runId && !became.current) await leaveShell(device.device, shell!, session!);
        await startMove(device.device, runId ?? became.current!, { label: device.label, text: text.trim() });
      }
      close();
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
    <Modal id="move-run-dialog" width={520} onClose={close} onSubmit={() => void submit()} busy={busy}>
      <div className="text-[15px] font-semibold text-ink">{from ? "Continue on this computer" : "Continue on another machine"}</div>
      {from && !here && <span className="text-[11.5px] text-ink-faint">{`asking ${from.node}…`}</span>}
      {!from && (
        <div className="flex flex-col gap-1.5">
          <div className={SECTION_LABEL}>ON</div>
          <div className="flex flex-row flex-wrap gap-1.5">
            {fleet.map((d) => {
              const off = d.control === "control" ? null : NOT_CONTROLLED[d.control ?? "off"];
              const p = previews[d.device];
              const why = off ?? (!p ? "asking…" : refusal(p.there) ?? (refusal(p.here) === stuck ? null : refusal(p.here)));
              return (
                <button key={d.device} id={`move-to-${d.device}`} type="button" aria-pressed={d === device} disabled={busy || !!off || !takes(p)}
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
      )}
      {here && "commits" in here && (
        <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-well px-3 py-2">
          {line("Conversation", (
            <span className="flex flex-row items-center gap-1.5">
              <AgentIcon a={{ harness: provider, icon: null }} />
              {[PROVIDER_LABEL[provider], talk].filter(Boolean).join(" · ")}
            </span>
          ))}
          {line("Commits not pushed", commitsLine(here))}
          {line("Uncommitted", filesLine(here))}
        </div>
      )}
      {ready && !stuck && (
        <>
          <div className="flex flex-col gap-1.5">
            <div className={SECTION_LABEL}>THEN SAY</div>
            <input id="move-run-text" autoFocus disabled={busy} value={text} onChange={(e) => setText(e.target.value)} placeholder={`optional: what to do next ${from ? "here" : "there"}`}
              aria-label={`What to tell the agent once it is ${from ? "here" : "there"}`}
              className="rounded-md border border-line bg-transparent px-2 py-1 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-copper/50" />
          </div>
          <span className="text-[11.5px] leading-snug text-ink-muted">
            {`${from ? "Comes" : "Goes"} to a new worktree on ${to} through your hub. Nothing is pushed, and ${
              from ? `the folder on ${from.node}` : "this folder"
            } stays as it is. Ignored files, such as .env, don't travel.${shell ? " The agent leaves this terminal and shows in the agent view." : ""}`}
          </span>
        </>
      )}
      {(error ?? stuck) && <span className="text-[11.5px] text-blocked">{error ?? stuck}</span>}
      {again && (
        <button id="move-run-again" type="button" className="self-start text-[11.5px] text-copper hover:text-ink" onClick={askAgain}>Ask again</button>
      )}
      <Footer id="move-run-submit" busy={busy} disabled={!ready || !!stuck} onClose={close} onSubmit={() => void submit()}
        hint={working ? "The agent is working: it moves when this turn ends." : undefined}
        action={to ? `Continue on ${to}` : "Continue"} />
    </Modal>
  );
}

// How far a move is, above the run it concerns, with what can be done about it.
export function MoveBanner({ runId, move, thisNode, control, onOpen, onResume, onError }: {
  runId: string;
  move: RunMove;
  thisNode?: string;
  // whether the run's machine lets this one act on it
  control: boolean;
  onOpen?: (run: string) => void;
  onResume?: () => void;
  onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const { label: on, phase, runId: there } = move;
  const from = remoteRun(runId);
  const self = !!from && move.to === thisNode;
  const act = (work: () => Promise<unknown>) => {
    setBusy(true);
    void work().catch((e) => onError(said(e))).finally(() => setBusy(false));
  };
  const callOff = () => act(() => from ? callOffBring(from.node, from.run) : callOffMove(move.to, runId));
  // a new id each time: the last one's answer is remembered, and would ask nothing
  const askAgain = () =>
    act(() => from ? startBring(from.node, from.run, { cmdId: commandId(), text: "" }) : startMove(move.to, runId, { label: on, text: "" }));
  const target = self ? "this computer" : on;
  const back = from ? `Resume on ${from.node}` : "Resume here";
  const button = (id: string, label: string, run: () => void, main = false, title?: string) => (
    <button type="button" id={id} title={title} disabled={busy} className={`shrink-0 hover:text-ink disabled:opacity-50 ${main ? "text-copper" : "text-ink-muted"}`} onClick={run}>{label}</button>
  );
  return (
    <div id="agent-move-banner" className={`flex shrink-0 flex-row items-center gap-3 border-b px-6 py-1.5 text-[12px] ${
      phase === "failed" ? "border-blocked/40 bg-blocked/10 text-blocked" : "border-line bg-wait/10 text-ink-soft"
    }`}>
      <span className="min-w-0 flex-1">{moveText(move, from?.node ?? null, self)}</span>
      {phase === "waiting" && control && button("agent-move-stay", from ? "Stay there" : "Stay here", callOff, true)}
      {phase === "moved" && there && onOpen && button("agent-move-open", `Open on ${target}`, () => onOpen(self ? there : `${move.to}/${there}`), true)}
      {/* only the machine it was going to can ask again */}
      {phase === "unsure" && control && (!from || self) && button("agent-move-retry", "Ask again", askAgain, true)}
      {phase === "moved" && onResume && button("agent-move-resume", `${back} too`, onResume, false,
        `Starts a second agent from where this one stopped. The one on ${target} keeps going, and the two conversations part ways.`)}
      {phase === "unsure" && onResume && button("agent-move-resume", back, onResume, false, `If it did start on ${target}, two agents will work on this.`)}
      {phase === "failed" && control && button("agent-move-dismiss", "Dismiss", callOff)}
    </div>
  );
}
