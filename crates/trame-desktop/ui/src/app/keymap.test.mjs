import test from "node:test";
import assert from "node:assert/strict";
import { actionsFor, comboOf, pressed } from "./keymap.ts";

const ev = (key, code, mods = {}) => ({
  key,
  code,
  ctrlKey: !!mods.ctrl,
  altKey: !!mods.alt,
  shiftKey: !!mods.shift,
  metaKey: !!mods.meta,
});

const cases = [
  ["Mod is Ctrl", "app.find", ev("p", "KeyP", { ctrl: true }), true],
  ["Mod is Meta", "app.find", ev("p", "KeyP", { meta: true }), true],
  ["Shift is not ignored on a letter", "app.find", ev("P", "KeyP", { ctrl: true, shift: true }), false],
  ["Ctrl+( on QWERTY (Shift+9)", "term.splitRight", ev("(", "Digit9", { ctrl: true, shift: true }), true],
  ["Ctrl+( when the host reports the unshifted 9", "term.splitRight", ev("9", "Digit9", { ctrl: true, shift: true }), true],
  ["Ctrl+( on AZERTY (no Shift)", "term.splitRight", ev("(", "Digit5", { ctrl: true }), true],
  ["Ctrl+Shift+\\ by its physical key", "app.details", ev("|", "Backslash", { ctrl: true, shift: true }), true],
  ["Ctrl+Shift+\\ is not the sidebar's Ctrl+\\", "app.sidebar", ev("\\", "Backslash", { ctrl: true, shift: true }), false],
  ["Ctrl+\\ is the sidebar's", "app.sidebar", ev("\\", "Backslash", { ctrl: true }), true],
  ["Ctrl+1 on AZERTY, where 1 needs Shift", "tabs.go1", ev("&", "Digit1", { ctrl: true }), true],
  ["AZERTY's A key is KeyQ: no Ctrl+Q", "app.find", ev("a", "KeyQ", { ctrl: true }), false],
  ["Ctrl++ by Shift+=", "term.fontUp", ev("+", "Equal", { ctrl: true, shift: true }), true],
  ["Ctrl++ when the host reports =", "term.fontUp", ev("=", "Equal", { ctrl: true, shift: true }), true],
  ["numpad minus", "term.fontDown", ev("-", "NumpadSubtract", { ctrl: true }), true],
  ["Shift+← steps tabs", "term.prevTab", ev("ArrowLeft", "ArrowLeft", { shift: true }), true],
  ["plain ← does not", "term.prevTab", ev("ArrowLeft", "ArrowLeft"), false],
];
for (const [name, id, event, want] of cases) {
  test(name, () => assert.equal(pressed(id, event, {}), want));
}

test("a remapped action drops its defaults, and conflicts list every action on a combo", () => {
  const overrides = { "app.find": ["Ctrl+K"] };
  assert.equal(pressed("app.find", ev("k", "KeyK", { ctrl: true }), overrides), true);
  assert.equal(pressed("app.find", ev("p", "KeyP", { ctrl: true }), overrides), false);
  assert.deepEqual(actionsFor("Ctrl+Shift+W", { "app.find": ["Ctrl+Shift+W"] }).map((a) => a.id), ["app.find", "term.close"]);
});

test("a lone modifier records nothing", () => assert.equal(comboOf(ev("Shift", "ShiftLeft", { shift: true })), null));
