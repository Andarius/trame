// Copyright (c) 2027 Julien Brayere
// SPDX-License-Identifier: MIT

import { type ReactNode, useState } from "react";
import { Modal, Select } from "../plugins/web-api-overlays";
import { SECTION_LABEL } from "../term/controls";
import { Switch } from "./bot-faces";
import { toolTitle } from "./bot-tools";
import type { BotMachine, BotSharingAction, SharedBotSchedule, SharedBotStatus } from "./bot-types";
import { type BotTools } from "./BotTools";
import { Button, ErrorNote, Field, TextInput } from "./bot-ui";
import { elapsed } from "./presence";

const LABEL = `${SECTION_LABEL} uppercase`;
const FRESH_FOR = 30_000;
const isOnline = (machine: BotMachine | undefined, now: number) =>
  !!machine?.online && machine.at !== null && now - machine.at <= FRESH_FOR;
const isReady = (machine: BotMachine | undefined, now: number) =>
  isOnline(machine, now) && !!machine?.enabled && machine.ready;
const optionsFor = (devices: string[]) => devices.map((device) => ({ value: device, label: device }));

type Submit = (action: BotSharingAction) => void;

export function ShareBotReview({ name, device, available, busy, error, onClose, onShare }: {
  name: string;
  device: string;
  available: boolean;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onShare: (zone: string) => void;
}) {
  const [zone, setZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  return (
    <Modal label={`Share ${name}`} width={520} onClose={() => !busy && onClose()}>
      <div className="text-[15px] font-semibold text-ink">Share {name}</div>
      <div className="text-[12.5px] text-ink-soft">These settings go to your Trame hub and stay in sync across machines.</div>
      <div className="flex flex-col gap-1 rounded-lg border border-line bg-panel p-3 text-[12px] text-ink">
        <span>Name, role, inline instructions, face and color</span>
        <span>Agent, mode, sandbox requirement, model, effort and agent defaults</span>
        <span>Tool names, Slack switch and designated listener</span>
        <span>Schedules, including timing, prompts, time zones and machine assignments</span>
        <span>Run history metadata, including source, machine, timing and outcome</span>
      </div>
      <div className="text-[12px] text-ink-soft">Folders, files, images, tokens, tool hosts and environment settings, webhooks, and session content stay on their machine.</div>
      <Field label="Schedule time zone" hint={`Preferred machine for current schedules · ${device}`} group>
        <TextInput id="bot-share-zone" aria-label="Schedule time zone" mono disabled={busy} value={zone} onChange={(e) => setZone(e.target.value)} />
      </Field>
      {(error || !available) && <ErrorNote>{error || "Reconnect to the Trame hub to share this bot."}</ErrorNote>}
      <div className="flex flex-row justify-end gap-2">
        <Button onClick={onClose} disabled={busy}>Cancel</Button>
        <Button id="bot-share-confirm" variant="primary" disabled={busy || !available || !zone.trim()} onClick={() => onShare(zone.trim())}>Share bot</Button>
      </div>
    </Modal>
  );
}

export function BotMachines({ shared, device, slackEnabled, tools, busy, error, width, history, onUpdate }: {
  shared: SharedBotStatus;
  device: string;
  slackEnabled: boolean;
  tools: BotTools;
  busy: boolean;
  error: string | null;
  width: number;
  history: ReactNode;
  onUpdate: Submit;
}) {
  const [confirm, setConfirm] = useState<"local" | "remote" | "unshare" | null>(null);
  const now = Date.now();
  const devices = [...new Set([device, ...shared.devices.map((machine) => machine.device)])];
  const missing = tools.list?.filter((tool) => shared.requiredTools.includes(tool.name) && !tool.token).map((tool) => tool.name) ?? [];
  const canEdit = shared.online && !shared.conflict && !busy;
  // the hub never took the first save: only giving up is left
  const unaccepted = shared.revision === 0;
  const roomy = width >= 580;
  const describe = (name: string) => {
    if (name === device) return "This machine";
    if (shared.schedules.some((schedule) => schedule.preferred === name)) return "Preferred";
    if (shared.schedules.some((schedule) => schedule.alternate === name)) return "Alternate";
    return null;
  };
  const local = shared.devices.find((machine) => machine.device === device);
  const machines = local ? shared.devices : [...shared.devices, { device, enabled: shared.enabled, ready: false, reason: null, at: null, online: false }];
  const eligible = shared.devices.filter((m) => isOnline(m, now) && m.enabled && m.slackReady).map((m) => m.device);
  const listeners = optionsFor([...new Set([...eligible, ...(shared.listener ? [shared.listener] : [])])]);
  const resolve = () => {
    if (!confirm) return;
    onUpdate(confirm === "unshare" ? { action: "unshare" } : { action: "resolve", choice: confirm });
    setConfirm(null);
  };
  const confirmLabel = confirm === "unshare" ? "Stop sharing" : confirm === "local" ? "Publish this machine’s version" : "Use the hub version";

  return (
    <div id="bot-machines" className="flex w-full max-w-[840px] flex-col gap-5 px-7 py-[18px]">
      {shared.stopping && <ErrorNote>{`Stopping sharing${shared.problem ? `: ${shared.problem}` : ""}. Its schedules run here again once the hub confirms.`}</ErrorNote>}
      {unaccepted && !shared.stopping && <ErrorNote>{`The hub has not accepted this bot${shared.problem ? `: ${shared.problem}` : ""}. Its schedules are paused here until it does or you stop sharing.`}</ErrorNote>}
      {!shared.online && !unaccepted && <ErrorNote>Hub unavailable. Shared schedules are skipped while the hub is offline. They cannot start locally.</ErrorNote>}
      {shared.conflict && (
        <div className="flex flex-col gap-2 rounded-lg border border-line bg-panel p-3">
          <div className="text-[12.5px] font-semibold text-wait">Shared settings conflict</div>
          <div className="text-[12px] text-ink-soft">{shared.problem || "This machine and the hub have different settings. Choose which version to use."}</div>
          {shared.differences?.map(({ field, local, remote }) => (
            <Field label={field} key={field} group>
              <div className={`flex gap-2 ${roomy ? "flex-row" : "flex-col"}`}>
                <ConflictValue label="This machine" value={local} roomy={roomy} />
                <ConflictValue label="Hub" value={remote} roomy={roomy} />
              </div>
            </Field>
          ))}
          <div className="flex flex-row flex-wrap gap-2">
            <Button disabled={!shared.online || busy} onClick={() => setConfirm("remote")}>Use hub version…</Button>
            <Button disabled={!shared.online || busy} onClick={() => setConfirm("local")}>Publish this version…</Button>
          </div>
        </div>
      )}
      {shared.online && !shared.conflict && shared.problem && !local?.reason && !missing.length && <ErrorNote>{shared.problem}</ErrorNote>}
      {shared.error && <ErrorNote>{shared.error}</ErrorNote>}
      {error && <ErrorNote>{error}</ErrorNote>}
      <div className="flex flex-col gap-2.5">
        <div className={LABEL}>Run on these machines</div>
        <div className="flex flex-col gap-1">
          {machines.map((machine) => (
            <MachineRow key={machine.device} machine={machine} detail={describe(machine.device)} now={now} roomy={roomy}
              local={machine.device === device} enabled={shared.enabled} switchDisabled={busy || (!shared.enabled && !canEdit)} missing={missing} openSetup={tools.openSetup}
              onEnable={(enabled) => onUpdate({ action: "enable", enabled })} />
          ))}
        </div>
      </div>
      <div className="flex flex-col gap-3">
        <div className={LABEL}>Schedules</div>
        {!shared.schedules.length && <span className="text-[12px] text-ink-muted">No schedules. Add one in Wiring.</span>}
        {shared.schedules.map((schedule) => (
          <ScheduleRouting key={JSON.stringify([schedule.id, schedule.zone, schedule.preferred, schedule.alternate])}
            schedule={schedule} machines={machines} devices={devices} now={now} online={shared.online}
            locked={!canEdit} roomy={roomy} onUpdate={onUpdate} />
        ))}
      </div>
      <div className="flex flex-col gap-2 border-t border-line pt-4">
        <div className={LABEL}>Slack</div>
        <div className="flex flex-row flex-wrap items-end justify-between gap-2">
          <div className="flex min-w-0 flex-col gap-1">
            <div className="text-[12.5px] font-semibold text-ink">Mention listener</div>
            <div className="text-[12px] text-ink-muted">{slackEnabled ? "To move the listener, enable Slack and configure its tokens on the new machine first." : "Slack is off. Set it up in Wiring."}</div>
          </div>
          <div role="group" aria-label="Slack mention listener" className="min-w-[136px]">
            {canEdit && slackEnabled && listeners.length > 0 ? (
              <Select value={shared.listener ?? ""} placeholder="None" options={listeners} onChange={(listener) => onUpdate({ action: "listener", listener: listener || null })} />
            ) : <div className="rounded-md border border-chipline px-2 py-1.5 text-xs text-ink-muted">{shared.listener || "None"}</div>}
          </div>
        </div>
      </div>
      <div className="flex flex-col gap-2 border-t border-line pt-4">
        <div className={LABEL}>Recent runs</div>
        {history}
      </div>
      {shared.source && (
        <Button id="bot-stop-sharing" className="self-start" disabled={unaccepted ? busy : !canEdit} onClick={() => setConfirm("unshare")}>Stop sharing…</Button>
      )}
      {confirm && (
        <Modal label={confirmLabel} width={460} onClose={() => setConfirm(null)}>
          <div className="text-[15px] font-semibold text-ink">{confirmLabel}?</div>
          <div className="text-[12.5px] text-ink-soft">
            {confirm === "unshare" ? "This bot returns to local scheduling on this machine. Other machines lose their shared assignments."
              : confirm === "local" ? "This machine’s settings replace the shared settings on the hub."
              : "The hub’s settings replace the shared settings on this machine."}
          </div>
          <div className="flex flex-row justify-end gap-2">
            <Button onClick={() => setConfirm(null)}>Cancel</Button>
            <Button variant="primary" disabled={(!shared.online && !unaccepted) || busy} onClick={resolve}>{confirmLabel}</Button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function ConflictValue({ label, value, roomy }: { label: string; value: unknown; roomy: boolean }) {
  const text = value == null ? "None" : typeof value === "string" ? value || "Empty" : JSON.stringify(value, null, 2);
  return (
    <div className={`flex min-w-0 flex-col gap-1 rounded-md border border-line bg-canvas p-2 ${roomy ? "flex-1" : ""}`}>
      <span className="text-[11px] font-medium text-ink-muted">{label}</span>
      <div className="max-h-[130px] overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px] text-ink">{text}</div>
    </div>
  );
}

function MachineRow({ machine, detail, now, roomy, local, enabled, switchDisabled, missing, openSetup, onEnable }: {
  machine: BotMachine;
  detail: string | null;
  now: number;
  roomy: boolean;
  local: boolean;
  enabled: boolean;
  switchDisabled: boolean;
  missing: string[];
  openSetup: (name: string) => void;
  onEnable: (enabled: boolean) => void;
}) {
  const online = isOnline(machine, now);
  const missingHere = local && missing.length > 0;
  const readiness = !online ? "Unavailable" : !machine.enabled ? "Disabled" : missingHere
    ? `Missing ${missing.map(toolTitle).join(", ")} ${missing.length === 1 ? "token" : "tokens"}`
    : machine.ready ? "Ready" : machine.reason || "Not ready";
  const [tone, dot] = !online || !machine.enabled ? ["text-ink-muted", "bg-ink-muted"]
    : machine.ready && !missingHere ? ["text-live", "bg-live"] : ["text-wait", "bg-wait"];
  return (
    <div className="flex flex-row flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-line bg-panel px-3.5 py-2.5">
      <div className="flex min-w-[92px] flex-1 flex-col gap-0.5">
        <span className="truncate text-[12.5px] font-semibold text-ink" title={machine.device}>{machine.device}</span>
        {detail && <span className="text-[11px] text-ink-muted">{detail}</span>}
      </div>
      <span className="min-w-[105px] flex-1 text-[12px] text-ink-soft">{online ? "Online" : machine.at === null ? "Offline" : `Last seen ${elapsed(machine.at, now)} ago`}</span>
      <span className={`flex min-w-[125px] flex-1 flex-row items-center gap-1.5 text-[12px] ${tone}`}>
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dot}`} />
        {readiness}
      </span>
      {(local || roomy) && (
        <div className={`flex shrink-0 flex-row flex-wrap items-center justify-end gap-2 ${roomy ? "w-[118px]" : "max-w-full"}`}>
          {local && missing.length === 1 && (
            <Button id={`bot-machine-token-${missing[0]}`} size="sm" title={`Set ${toolTitle(missing[0])} token`} onClick={() => openSetup(missing[0])}>Set token</Button>
          )}
          {local && <Switch on={enabled} disabled={switchDisabled} onChange={onEnable} label="Enable bot on this machine" />}
        </div>
      )}
      {local && missing.length > 1 && (
        <div className="flex w-full flex-row flex-wrap gap-2">
          {missing.map((name) => <Button key={name} id={`bot-machine-token-${name}`} size="sm" onClick={() => openSetup(name)}>Set {toolTitle(name)} token</Button>)}
        </div>
      )}
    </div>
  );
}

function ScheduleRouting({ schedule, machines, devices, now, online, locked, roomy, onUpdate }: {
  schedule: SharedBotSchedule;
  machines: BotMachine[];
  devices: string[];
  now: number;
  online: boolean;
  locked: boolean;
  roomy: boolean;
  onUpdate: Submit;
}) {
  const [preferred, setPreferred] = useState(schedule.preferred);
  const [alternate, setAlternate] = useState(schedule.alternate ?? "");
  const [zone, setZone] = useState(schedule.zone);
  const dirty = preferred !== schedule.preferred || alternate !== (schedule.alternate ?? "") || zone.trim() !== schedule.zone;
  const options = [...new Set([...devices, schedule.preferred, ...(schedule.alternate ? [schedule.alternate] : [])])].filter(Boolean);
  const preferredReady = isReady(machines.find((machine) => machine.device === schedule.preferred), now);
  const alternateReady = isReady(machines.find((machine) => machine.device === schedule.alternate), now);
  const note = !schedule.enabled ? "Schedule paused." : !online ? null
    : preferredReady && alternateReady ? `${schedule.preferred} gets a 30-second head start while ready.`
    : !preferredReady && alternateReady ? `${schedule.alternate} can start immediately while ${schedule.preferred} is unavailable.`
    : schedule.alternate && !alternateReady ? `${schedule.alternate} is unavailable as an alternate.`
    : !preferredReady ? `${schedule.preferred} is unavailable and no alternate is assigned.` : null;
  const daily = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(schedule.cron);
  const when = daily ? `${daily[2].padStart(2, "0")}:${daily[1].padStart(2, "0")} every day` : schedule.cron;

  return (
    <div className="flex flex-col gap-2">
      <div className={`flex gap-2.5 ${roomy ? "flex-row items-end" : "flex-col"}`}>
        <div className={`min-w-0 ${roomy ? "flex-1" : "shrink-0"}`}>
          <div className="text-[12.5px] font-semibold text-ink">{schedule.name}</div>
          <div className="text-[12px] text-ink-soft" title={schedule.cron}>{when}{locked && ` · ${schedule.zone}`}</div>
        </div>
        <div className="flex min-w-0 flex-row flex-wrap gap-2">
          <Field label="Preferred" group className="w-[120px]">
            {locked ? <span className="text-xs text-ink-muted">{schedule.preferred}</span> : <Select value={preferred} options={optionsFor(options.filter((name) => name !== alternate))} onChange={setPreferred} />}
          </Field>
          <Field label="Alternate" group className="w-[120px]">
            {locked ? <span className="text-xs text-ink-muted">{schedule.alternate || "None"}</span> : <Select value={alternate} options={[{ value: "", label: "None" }, ...optionsFor(options.filter((name) => name !== preferred))]} onChange={setAlternate} />}
          </Field>
          {!locked && (
            <Field label="Time zone" className="w-[120px]" group>
              <TextInput id={`bot-schedule-zone-${schedule.id}`} aria-label="Time zone" mono value={zone} onChange={(e) => setZone(e.target.value)} />
            </Field>
          )}
        </div>
      </div>
      {!locked && dirty && (
        <Button id={`bot-schedule-routing-${schedule.id}`} variant="primary" className="self-end" disabled={!preferred || !zone.trim()}
          onClick={() => onUpdate({ action: "schedule", scheduleId: schedule.id, zone: zone.trim(), preferred, alternate: alternate || null })}>
          Save routing
        </Button>
      )}
      {note && <span className="text-[12px] text-ink-muted">{note}</span>}
    </div>
  );
}
