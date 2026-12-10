// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame core/tags.ts (licenses/trame-MIT.txt).
export const tagKey = (label: string) =>
  label.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

export const TAG_COLORS = ["#6b7280", "#c98a63", "#e3c567", "#7bd88f", "#5fc2b0", "#6aa9e0", "#a78bd8", "#dd8ab8", "#e06c75"] as const;

// `team:devops` reads as a namespace and a value
export function splitTagLabel(label: string): { ns: string | null; value: string } {
  const i = label.indexOf(":");
  if (i <= 0 || i === label.length - 1) return { ns: null, value: label };
  return { ns: label.slice(0, i).trim(), value: label.slice(i + 1).trim() };
}

// a hue as a pill: tinted fill, the hue as text
export const tagTint = (color: string) => ({ backgroundColor: `${color}2e`, color });
