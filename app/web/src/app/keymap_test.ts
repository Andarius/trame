import { expect, test } from "bun:test";
import { actionsFor, pressed, showCombo } from "./keymap";

const ev = (key: string, code: string, mods: { ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean } = {}) => ({
  key,
  code,
  ctrlKey: !!mods.ctrl,
  altKey: !!mods.alt,
  shiftKey: !!mods.shift,
  metaKey: !!mods.meta,
});

test.each([
  ["Mod is Ctrl", "app.find", ev("p", "KeyP", { ctrl: true }), true],
  ["Mod is ⌘", "app.find", ev("p", "KeyP", { meta: true }), true],
  ["Shift is not ignored on a letter", "app.find", ev("P", "KeyP", { ctrl: true, shift: true }), false],
  ["Ctrl+( on QWERTY (Shift+9)", "term.splitRight", ev("(", "Digit9", { ctrl: true, shift: true }), true],
  ["Ctrl+( on AZERTY (no Shift)", "term.splitRight", ev("(", "Digit5", { ctrl: true }), true],
  ["Ctrl+Shift+\\ by its physical key", "app.details", ev("|", "Backslash", { ctrl: true, shift: true }), true],
  ["Ctrl+1 on AZERTY, where 1 needs Shift", "tabs.go1", ev("&", "Digit1", { ctrl: true }), true],
  ["AZERTY's A key is KeyQ: no Ctrl+Q", "app.reload", ev("a", "KeyQ", { ctrl: true }), false],
  ["Ctrl++ by Shift+=", "term.fontUp", ev("+", "Equal", { ctrl: true, shift: true }), true],
  ["numpad minus", "term.fontDown", ev("-", "NumpadSubtract", { ctrl: true }), true],
  ["Shift+← steps tabs", "term.prevTab", ev("ArrowLeft", "ArrowLeft", { shift: true }), true],
  ["plain ← does not", "term.prevTab", ev("ArrowLeft", "ArrowLeft"), false],
])("%s", (_, id, e, want) => {
  expect(pressed(id, e, {})).toBe(want);
});

test("a remapped action drops its defaults, and conflicts list every action on a combo", () => {
  const o = { "app.find": ["Ctrl+K"] };
  expect(pressed("app.find", ev("k", "KeyK", { ctrl: true }), o)).toBe(true);
  expect(pressed("app.find", ev("p", "KeyP", { ctrl: true }), o)).toBe(false);
  expect(actionsFor("Ctrl+Shift+W", { "app.find": ["Ctrl+Shift+W"] }).map((a) => a.id)).toEqual(["app.find", "term.close"]);
});

test.each([
  ["Mod+]", "Ctrl+]", "⌘]"],
  ["Mod+Shift+P", "Ctrl+Shift+P", "⌘⇧P"],
  ["Meta+D", "Super+D", "⌘D"],
  ["Ctrl+Alt+ArrowLeft", "Ctrl+Alt+←", "⌃⌥←"],
  ["Mod+Enter", "Ctrl+Enter", "⌘↵"],
])("%s reads %s, or %s on a Mac", (combo, other, mac) => {
  expect(showCombo(combo, false)).toBe(other);
  expect(showCombo(combo, true)).toBe(mac);
});
