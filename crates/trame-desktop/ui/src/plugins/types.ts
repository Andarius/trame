import type { ComponentType } from "react";
import type { PageDetail, Session } from "../api";
import type { HostRef } from "../reconciler";

/** What the host hands a panel. A panel may declare only the props it uses. */
export type PanelProps = {
  onOpenSettings: () => void;
  onOpenPage: (id: string) => void;
  onOpenSession: (id: string) => void;
  /** the sidebar column, for a plugin that declares `column`: portal its list there */
  column?: HostRef | null;
};

export type CardFace = { name: string; avatar: string | null };

/** A plugin block as a page stores it; the fields besides `type` and `id` are the plugin's. */
export type PluginBlockData = { type: string; id?: string; [field: string]: unknown };

/** What the host hands a plugin's block view. */
export type BlockViewProps = {
  block: PluginBlockData;
  /** off, the view only shows what the block holds */
  enabled: boolean;
  onPatch: (patch: Record<string, unknown>) => void;
  onRemove: () => void;
  /** a new empty block of the same type above or below; returns its id */
  onInsert: (where: "above" | "below") => string;
  /** the plugin's settings, where it is turned on */
  onOpenSettings: () => void;
};

/** A block type a plugin owns: its "/" menu entry, a new block's fields and its view. */
export type PluginBlock = {
  type: string;
  label: string;
  hint: string;
  /** a new block's fields besides `type` and `id` */
  create: () => Record<string, unknown>;
  View: ComponentType<BlockViewProps>;
  /** a page holding one widens so text and these blocks share one edge */
  wide?: boolean;
};

/** What a plugin shows in the host's own views; the host renders these and never names a plugin. */
export type FrontendPlugin = {
  id: string;
  requires?: { version?: number; capabilities?: readonly string[] };
  /** its own sidebar view; without one the plugin lives in Settings and its host hooks */
  Panel?: ComponentType<PanelProps>;
  /** the Panel fills the sidebar column (through `PanelProps.column`); without it the rail stands alone */
  column?: boolean;
  Settings?: ComponentType;
  /** under a page's brief */
  PageHeader?: ComponentType<{ page: PageDetail; onDone: () => void }>;
  /** in a database page's header, before "New row"; `onDone` reloads the table */
  DatabaseActions?: ComponentType<{ dbId: string; onDone: () => void }>;
  /** a choice in an empty database's "start" options; `onDone` reloads the table */
  DatabaseEmpty?: ComponentType<{ dbId: string; onDone: () => void }>;
  /** a small mark on a card's board tile and story row */
  CardBadge?: ComponentType<{ sessionId: string }>;
  /** who handed me each card, by session id: a face after its title on the graph */
  useCardFaces?: () => Record<string, CardFace>;
  /** extra rows (`FieldRow`s) in the card view's field grid; `specs` is the spec page's content */
  CardFields?: ComponentType<{ session: Session; specs: unknown[] }>;
  /** marks that are metadata: hidden in text, and a line holding only them is not empty */
  metadataMarks?: string[];
  /** block types it renders in pages */
  blocks?: PluginBlock[];
};
