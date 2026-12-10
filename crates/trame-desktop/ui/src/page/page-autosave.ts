// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/page/page-autosave.ts and useBlockDoc.ts.
import type { Block, PageDetail } from "../api";
import { currentBlockIndex, ensureIds, sameContent } from "./page-ids.ts";

type Patch = { content?: Block[]; title?: string; tags?: string[] };
type Snapshot = { page: PageDetail | null; error: string; saving: boolean };
type Load = () => Promise<PageDetail>;
type Save = (patch: Patch) => Promise<unknown>;

export const SAVE_DELAY = 800;

export class PageDocument {
  private snapshot: Snapshot = { page: null, error: "", saving: false };
  private listeners = new Set<(origin?: symbol) => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private writing?: Promise<void>;
  private pending?: Patch;
  private revision = 0;
  private load: Load;
  private save: Save;
  private focused: () => boolean;

  constructor(load: Load, save: Save, focused: () => boolean) {
    this.load = load;
    this.save = save;
    this.focused = focused;
  }

  read = () => this.snapshot;
  subscribe = (listener: (origin?: symbol) => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private publish(state: Partial<Snapshot>, origin?: symbol) {
    this.snapshot = { ...this.snapshot, ...state };
    for (const listener of this.listeners) listener(origin);
  }

  async refresh(poll = false) {
    const busy = () => this.pending || this.writing || (poll && this.focused());
    if (busy()) return;
    const revision = ++this.revision;
    try {
      const page = await this.load();
      if (revision !== this.revision || busy()) return;
      const previous = this.snapshot.page?.content;
      if (previous && sameContent(previous, page.content)) page.content = previous;
      const content = ensureIds(page.content.length ? page.content : [{ type: "text", text: "" }]);
      if (JSON.stringify(this.snapshot.page) !== JSON.stringify(page) || this.snapshot.error) {
        this.publish({ page, error: "" });
      }
      if (!page.content.length || content.some((b, i) => b !== page.content[i])) {
        this.edit({ content });
        await this.flush();
      }
    } catch (error) {
      if (revision === this.revision) this.publish({ error: String(error) });
    }
  }

  private edit(patch: Patch, origin?: symbol) {
    if (!this.snapshot.page) return;
    ++this.revision;
    this.pending = { ...this.pending, ...patch };
    const typingOrigin = this.snapshot.saving && !this.snapshot.error ? origin : undefined;
    this.publish({ page: { ...this.snapshot.page, ...patch }, error: "", saving: true }, typingOrigin);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.flush(); }, SAVE_DELAY);
  }

  changeBlocks = (content: Block[], origin?: symbol) => this.edit({ content }, origin);

  changeTitle = (title: string) => {
    if (title === this.snapshot.page?.title) return;
    this.edit({ title });
  };

  changeTags = (tags: string[]) => this.edit({ tags });

  flush = async (): Promise<void> => {
    clearTimeout(this.timer);
    if (this.writing) {
      await this.writing;
      if (this.pending && !this.snapshot.error) await this.flush();
      return;
    }
    const patch = this.pending;
    if (!patch) return;
    this.pending = undefined;
    this.writing = this.save(patch).then(() => {
      this.publish({ saving: !!this.pending, error: "" });
    }).catch((error) => {
      this.pending = { ...patch, ...this.pending };
      this.publish({ saving: false, error: String(error) });
    }).finally(() => { this.writing = undefined; });
    await this.writing;
  };

  retry = async () => {
    if (this.pending) await this.flush();
    else await this.refresh();
  };

  changeBlock = async (index: number, change: (blocks: Block[], at: number) => Block[]) => {
    const before = this.snapshot.page;
    if (!before) return;
    await this.flush();
    if (this.snapshot.error) return;
    const revision = this.revision;
    try {
      const current = await this.load();
      if (this.revision !== revision) return;
      const at = currentBlockIndex(before.content, current.content, index);
      if (at < 0) {
        this.publish({ page: current, error: "This block has changed. Review the refreshed page and try again." });
        return;
      }
      const updated = change(current.content, at);
      if (updated !== current.content) {
        this.changeBlocks(ensureIds(updated));
        await this.flush();
      }
    } catch (error) {
      this.publish({ error: String(error) });
    }
  };
}
