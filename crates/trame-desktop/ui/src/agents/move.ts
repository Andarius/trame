// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Moving a run to another machine: how far it is, and what would travel, in words.

export type MovePhase = "waiting" | "sending" | "starting" | "moved" | "unsure" | "failed";
// `runId`: the run it became there
export type RunMove = { to: string; label: string; phase: MovePhase; runId?: string | null; error?: string | null };
export type MoveHere = { branch?: string | null; commits: number; changed: number; added: number };
type Refusal = { error: string };
export type MovePreview = { here: MoveHere | Refusal; there?: { checkout: string } | Refusal };

export const refusal = (x: object | undefined) => (x && "error" in x ? (x as Refusal).error : null);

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

export const commitsLine = (h: MoveHere) => (h.commits ? `${h.commits}${h.branch ? ` on ${h.branch}` : ""}` : "none");
export const filesLine = (h: MoveHere) =>
  [h.changed && `${h.changed} changed`, h.added && `${h.added} new file${h.added > 1 ? "s" : ""}`].filter(Boolean).join(" · ") || "none";
