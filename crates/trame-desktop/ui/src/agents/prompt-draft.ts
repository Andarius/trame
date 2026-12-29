// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// The message being written to a run, until the run takes it. It outlives the views that show it.
import type { Picture } from "../api";
import type { Reply, RunStatus } from "./agent-run-state";
import { dropName, picturesOf, type PromptImage, type Resize, takeImages } from "./prompt-images.ts";
import { type Recall, recallStep } from "./prompt-recall.ts";

export type HeldImage = PromptImage & { key: number };
export type Draft = {
  text: string;
  images: HeldImage[];
  /** how many pastes and picks are not read yet */
  reading: number;
  /** locks the message: `soon` can still be stopped, `out` waits for the run's answer */
  sending: false | "soon" | "out";
  notice: string | null;
};
/** What a view knows of its run; no `status` until it is attached. */
export type RunNow = { status?: RunStatus; writer: boolean; connected: boolean; epoch: string | null; canResume: boolean };
export type DraftView = {
  run: RunNow;
  send: (message: { text: string; images?: string[]; pictures?: Picture[] }) => Promise<Reply>;
  restart: () => Promise<void>;
};
export type DraftHost = {
  resize: Resize;
  upload: (image: Blob, signal: AbortSignal) => Promise<string>;
  /** resolves once the message is drawn as sending */
  painted: () => Promise<unknown>;
};

const EMPTY: Draft = { text: "", images: [], reading: 0, sending: false, notice: null };
const LEFT = "Not sent: the conversation was closed before the message went out.";
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isOver = (status?: RunStatus) => status === "stopped" || status === "failed";

/** Why `run` takes no message now; null when it does. */
export function refusal(run: RunNow): string | null {
  if (!run.writer) return "Not sent: this window no longer drives this run.";
  if (run.status === "ready" || (isOver(run.status) && run.canResume)) return null;
  return "Not sent: the agent is no longer ready for a message.";
}

/** What becomes of a message to a run restarted from `epoch`: it waits, goes out, or stays for a reason. */
export function afterRestart(run: RunNow, epoch: string | null): "wait" | "go" | { reason: string } {
  if (!run.connected || !run.status || run.status === "starting") return "wait";
  if (isOver(run.status)) return run.epoch === epoch ? "wait" : { reason: "Not sent: the agent stopped before it was ready." };
  const reason = refusal(run);
  return reason ? { reason } : "go";
}

export class PromptDraft {
  state = EMPTY;
  private host: DraftHost;
  private listeners = new Set<() => void>();
  // the views showing the run, the one to send through last
  private views: DraftView[] = [];
  private seats = { taken: 0 };
  private nextKey = 0;
  private changes = 0;
  private recalled: Recall | null = null;
  // `changes` when Enter was pressed before everything was read: any more, and it is not sent
  private askedAt?: number;
  // until the message is out: aborting it stops the uploads
  private going?: AbortController;
  private restartedFrom?: { epoch: string | null };
  // the images' ids, while a view that was just opened is not attached yet
  private uploaded?: string[];

  constructor(host: DraftHost) {
    this.host = host;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  tell = (notice: string | null) => this.set({ notice });

  setText(text: string) {
    if (this.state.sending || text === this.state.text) return;
    this.changes++;
    this.set({ text });
  }

  /** Puts an earlier (`back`) or later prompt of `sent` in place of the text, past the last one the text it replaced; false when there is none. */
  recall(sent: readonly string[], back: boolean): boolean {
    const next = this.state.sending ? null : recallStep(sent, this.recalled, back, this.state.text);
    if (!next) return false;
    this.recalled = next.recall;
    this.setText(next.text);
    return true;
  }

  /** Reads `files` into the message. A paste gives them later: none when it was one of text, which `setText` got first. */
  async add(files: File[] | Promise<File[]>) {
    const paste = Promise.resolve(files);
    if (this.state.sending) return void paste.catch(() => {});
    if (Array.isArray(files) && !files.length) return;
    const before = ++this.changes;
    this.set({ reading: this.state.reading + 1, notice: null });
    let refused: string | null = null;
    try {
      const got = await paste;
      if (!got.length && this.changes === before) throw new Error("Nothing was pasted: no copied file is an image.");
      // the text of a paste made before Enter is no change made after it
      if (!got.length && this.askedAt !== undefined && this.changes > this.askedAt) this.askedAt++;
      refused = await takeImages(got, this.seats, this.host.resize, (image) =>
        this.set({ images: [...this.state.images, { ...image, key: this.nextKey++ }] }), !Array.isArray(files));
    } catch (e) {
      refused = messageOf(e);
    }
    this.set({ reading: this.state.reading - 1 });
    if (refused) {
      this.askedAt = undefined;
      this.tell(refused);
    }
    if (this.state.reading || this.askedAt === undefined) return;
    const unchanged = this.askedAt === this.changes;
    this.askedAt = undefined;
    const view = this.views.at(-1);
    if (!unchanged || !view) return;
    const reason = refusal(view.run);
    if (reason) this.tell(reason);
    else void this.submit(view);
  }

  /** Takes an image out, and its name out of the text. */
  remove(key: number) {
    const { text, images, sending } = this.state;
    const at = images.findIndex((image) => image.key === key);
    if (sending || at < 0) return;
    this.changes++;
    this.seats.taken--;
    this.set({ text: dropName(text, at + 1), images: images.filter((_, i) => i !== at), notice: null });
  }

  /** Sends the message through `view`, once everything in it is read and its run is there to take it. */
  async submit(view: DraftView) {
    const { text, images, reading, sending } = this.state;
    if (sending || refusal(view.run)) return;
    this.views = [...this.views.filter((v) => v !== view), view];
    if (reading) {
      this.askedAt = this.changes;
      return;
    }
    if (!text.trim() && !images.length) return;
    const going = this.going = new AbortController();
    this.set({ sending: "soon", notice: null });
    if (!isOver(view.run.status)) return this.upload(going);
    this.restartedFrom = { epoch: view.run.epoch };
    await view.restart().catch((e) => {
      if (this.going === going) this.keep(messageOf(e));
    });
  }

  /** Stops a message on its way, keeping it; false when none is, or the run already has it. */
  stop(): boolean {
    if (this.state.sending !== "soon" && this.askedAt === undefined) return false;
    this.keep(null);
    return true;
  }

  /** `view` shows the run from now on. */
  join(view: DraftView) {
    this.views.push(view);
  }

  /** `view`'s run changed: a message waiting for it may go out now, or never. */
  follow(view: DraftView) {
    if (view !== this.views.at(-1)) return;
    if (this.uploaded) void this.prompt(this.uploaded);
    if (!this.restartedFrom) return;
    const next = afterRestart(view.run, this.restartedFrom.epoch);
    if (next === "wait") return;
    if (next === "go") {
      this.restartedFrom = undefined;
      void this.upload(this.going!);
    } else this.keep(next.reason);
  }

  /** `view` is gone. Uploads go on, in case the run is shown again before they end. */
  leave(view: DraftView) {
    this.views = this.views.filter((v) => v !== view);
    const last = this.views.at(-1);
    if (last) this.follow(last);
    else if (this.askedAt !== undefined || this.restartedFrom || this.uploaded) this.keep(LEFT);
    else if (!this.state.text && !this.state.images.length) this.tell(null);
  }

  /** Forgets the message: the run took it, or is over. */
  clear() {
    this.seats.taken = 0;
    this.keep(null, { text: "", images: [] });
  }

  private set(change: Partial<Draft>) {
    this.state = { ...this.state, ...change };
    for (const listener of [...this.listeners]) listener();
  }

  /** Unlocks the message, with everything in it unless `change` says otherwise. */
  private keep(notice: string | null, change: Partial<Draft> = {}) {
    this.going?.abort();
    this.going = this.restartedFrom = this.uploaded = this.askedAt = undefined;
    this.set({ sending: false, notice, ...change });
  }

  // the images first: the message names the ids they got
  private async upload(going: AbortController) {
    const { images } = this.state;
    try {
      if (images.length) await this.host.painted();
      const ids = await Promise.all(images.map(({ blob }) => this.host.upload(blob, going.signal)));
      if (this.going === going) await this.prompt(ids);
    } catch (e) {
      if (this.going === going) this.keep(`Not sent: ${messageOf(e)}`);
    }
  }

  private async prompt(ids: string[]) {
    const view = this.views.at(-1);
    if (!view) return this.keep(LEFT);
    if (!view.run.status) {
      this.uploaded = ids;
      return;
    }
    const reason = refusal(view.run);
    if (reason) return this.keep(reason);
    this.going = this.uploaded = undefined;
    this.set({ sending: "out" });
    const { text, images } = this.state;
    const reply = await view.send(ids.length ? { text, images: ids, pictures: picturesOf(images) } : { text });
    if (reply.accepted) this.clear();
    else this.keep(reply.reason ?? "refused");
  }
}
