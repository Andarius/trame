// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/page/page-serialize.ts (licenses/trame-MIT.txt).
import { indentLevel, todoNumbers } from "./page-blocks.ts";

export type MdSourceBlock = {
  type: string;
  text?: string;
  done?: boolean;
  indent?: number;
  numbered?: boolean;
};

export function blocksToMarkdown(
  title: string,
  blocks: readonly MdSourceBlock[],
): string {
  const lines: string[] = [];
  if (title.trim()) lines.push(`# ${title.trim()}`, "");
  const numbers = todoNumbers(blocks);
  for (const [i, b] of blocks.entries()) {
    if (b.type === "heading") lines.push(`## ${b.text}`);
    else if (b.type === "todo") {
      lines.push(
        `${"  ".repeat(indentLevel(b.indent))}${numbers[i] ? `${numbers[i]}.` : "-"} [${b.done ? "x" : " "}] ${b.text}`,
      );
    } else if (b.type === "text") {
      lines.push(b.indent ? `${"  ".repeat(indentLevel(b.indent))}${b.text}` : b.text ?? "");
    }
  }
  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trim()}\n`;
}
