// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import type { BoardData, Project } from "../api.ts";
import { clientColor } from "../components/client-color.ts";
import { shellProject } from "./project-for.ts";
import type { TermInfo } from "./term-api.ts";

// what a window's taskbar icon shows on its corner: an image, else the name's first letter on the colour
export type WindowBadge = { id: string; name: string; image: string | null; color: string | null };

export function projectBadge(project: Project | null | undefined): WindowBadge | undefined {
  if (!project) return undefined;
  const { id, name, icon, color } = project;
  return { id, name, image: icon?.startsWith("data:image/") ? icon : null, color: clientColor(name, color) };
}

// the first project of these shells, by name as the agents list sorts them
export function firstProject(board: BoardData | null, shells: Pick<TermInfo, "card" | "project" | "cwd">[]): Project | undefined {
  const ids = new Set(shells.map((t) => shellProject(board, t)));
  return board?.projects.filter((p) => ids.has(p.id)).sort((a, b) => a.name.localeCompare(b.name))[0];
}
