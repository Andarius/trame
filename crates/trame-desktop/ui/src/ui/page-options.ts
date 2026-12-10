// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/ui/ui.tsx pageOptions (licenses/trame-MIT.txt).
import { ancestry, type TreePage } from "../tree";

type OptionPage = TreePage & { kind: string; title: string; icon: string | null; color: string | null };

// stories first, then plain pages (which become stories when a session attaches); duplicate titles get their parent's
export function pageOptions(
  stories: { id: string; title: string }[],
  pages: OptionPage[],
): { value: string; label: string; icon: string; chip?: { name: string; color: string | null } }[] {
  const titleCount = new Map<string, number>();
  for (const p of pages) titleCount.set(p.title, (titleCount.get(p.title) ?? 0) + 1);
  const byId = new Map(pages.map((p) => [p.id, p]));
  const disambig = (p: OptionPage) => {
    const parent = p.parent_id ? byId.get(p.parent_id) : undefined;
    return (titleCount.get(p.title) ?? 0) > 1 && parent ? `${p.title} · ${parent.title}` : p.title;
  };
  const chipOf = (id: string) => {
    for (const p of ancestry(byId.get(id), byId)) if (p.kind === "project") return { name: p.title, color: p.color };
  };
  return [
    ...stories.map((o) => ({ value: o.id, label: o.title, icon: "◇", chip: chipOf(o.id) })),
    ...pages.filter((p) => p.kind === "page").map((p) => ({ value: p.id, label: disambig(p), icon: "□", chip: chipOf(p.id) })),
  ];
}
