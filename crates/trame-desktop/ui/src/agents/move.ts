// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Moving a run to another machine: how far it is, and what would travel, in words.

export type MovePhase = "waiting" | "sending" | "starting" | "moved" | "unsure" | "failed";
// `runId`: the run it became there
export type RunMove = { to: string; label: string; phase: MovePhase; runId?: string | null; error?: string | null };
export type MoveHere = { branch?: string | null; commits: number; changed: number; added: number };
type Refusal = { error: string };
// the agents whose conversation another machine can go on with
export const movable = (agent: string | undefined) => agent === "claude" || agent === "codex";
// what the dialog moves: an agent view run, or the conversation of an agent in a shell
export type Mover = { run: string } | { shell: string; session: string };
// `cwd`: the folder a shell's conversation works in
export type MovePreview = { here: MoveHere | Refusal; there?: { checkout: string } | Refusal; cwd?: string | null };
type Previews = Record<string, MovePreview>;

export const refusal = (x: object | undefined) => (x && "error" in x ? (x as Refusal).error : null);

export const takes = (p: MovePreview | undefined) => !!p?.there && !refusal(p.there) && !refusal(p.here);

// the machine picked, while it still allows Control and its last answer was yes
export const destination = <D extends { device: string; control?: string | null }>(fleet: readonly D[], previews: Previews, picked: string | null) =>
  fleet.find((d) => d.device === picked && d.control === "control" && takes(previews[d.device])) ?? null;

// what travels, or why nothing can: one machine's failed answer doesn't speak for the others
export const travels = (previews: Previews, device: string | undefined) =>
  (device ? previews[device] : Object.values(previews).find((p) => !refusal(p.here)) ?? Object.values(previews)[0])?.here;

// the run no longer takes prompts here, or must not until its end is known
export const isAway = (move: RunMove | null | undefined) => !!move && move.phase !== "waiting" && move.phase !== "failed";

const ROW: Record<MovePhase, ((on: string) => string) | null> = {
  waiting: (on) => `moves to ${on} after this turn`,
  sending: (on) => `moving to ${on}…`,
  starting: (on) => `moving to ${on}…`,
  moved: (on) => `continued on ${on}`,
  unsure: (on) => `maybe on ${on}`,
  failed: null,
};
export const moveLabel = (move: RunMove | null | undefined) => (move ? ROW[move.phase]?.(move.label) ?? null : null);

// `from`: the other machine the run is on, if any; `self`: it comes to this computer
export function moveText(move: RunMove, from: string | null, self: boolean): string {
  const to = self ? "this computer" : move.label;
  const at = self ? "here" : "there";
  const left = from ? `on ${from}` : "here";
  const TEXT: Record<MovePhase, string> = {
    waiting: `The agent is working. It moves to ${to} when this turn ends: keep ${self ? "both machines" : from ?? "this computer"} awake until then.`,
    sending: `Moving to ${to}: sending the conversation and the work in ${from ? "its" : "this"} folder…`,
    starting: `Moving to ${to}: starting the agent ${at}…`,
    moved: `This run continues on ${to}. Its folder and changes are untouched ${left}.`,
    unsure: `${self ? "This computer" : to} stopped answering${from ? ` ${from}` : ""}. The run may already be going ${at}, so it is stopped ${left}.`,
    failed: `Not moved to ${to}: ${move.error ?? "it didn't work"}.`,
  };
  return TEXT[move.phase];
}

// why a run on the machine `from` can't come to this computer, and which of the two says so
export function bringRefusal(p: MovePreview | undefined, from: string): string | null {
  const [send, take] = [refusal(p?.here), refusal(p?.there)];
  // the answer names the machine a run goes to "there"
  const here = take?.replace(/ there\b/, " here").replace("that machine", "this computer");
  return send ? `${from} can't send it: ${send}` : here ? `This computer can't take it: ${here}` : null;
}

export const commitsLine = (h: MoveHere) => (h.commits ? `${h.commits}${h.branch ? ` on ${h.branch}` : ""}` : "none");
export const filesLine = (h: MoveHere) =>
  [h.changed && `${h.changed} changed`, h.added && `${h.added} new file${h.added > 1 ? "s" : ""}`].filter(Boolean).join(" · ") || "none";
