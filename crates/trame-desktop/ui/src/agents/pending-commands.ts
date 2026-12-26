// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import type { Reply } from "./agent-run-state";

/** Commands sent to a run, held until they are answered so a reconnect can send them again under the same id. */
export class PendingCommands {
  private open = new Map<string, { message: string; done: (r: Reply) => void; timer?: ReturnType<typeof setTimeout> }>();
  private idle?: () => void;

  /** After `limit` ms without an answer the command is refused and never sent again: a late approval is unsafe. */
  add(id: string, message: string, limit?: number): Promise<Reply> {
    return new Promise((done) => {
      const timer = limit === undefined ? undefined : setTimeout(() =>
        this.settle(id, { accepted: false, reason: "no answer from that machine: check the conversation before sending again" }), limit);
      this.open.set(id, { message, done, timer });
    });
  }

  settle(id: string, reply: Reply) {
    const c = this.open.get(id);
    if (!c) return;
    clearTimeout(c.timer);
    this.open.delete(id);
    c.done(reply);
    if (!this.open.size) this.idle?.();
  }

  unanswered = () => [...this.open.values()].map((c) => c.message);

  /** Calls `done` once no command waits for its answer. */
  whenIdle(done: () => void) {
    this.idle = done;
    if (!this.open.size) done();
  }

  refuseAll(reason: string) {
    for (const id of [...this.open.keys()]) this.settle(id, { accepted: false, reason });
  }
}
