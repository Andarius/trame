---
title: "v0.47.0 — Where your time went, and a terminal menu"
sidebar:
  label: "v0.47.0"
---

Insights gets a Time tab, a right click in a terminal opens a menu, and an agent's panel lists the pull requests its session opened. Codex questions now show as waiting on you.

## Features

- **Where your time went.** Insights has **General** and **Time** tabs. Time shows the hours per story and card: focus against demand, interruptions of a main story, a daily chronogram and your work rhythm (#700).
- **A terminal menu.** A right click in a terminal opens a menu with Copy, Paste, Split right, Split down, Open in its own window and Open folder. When the program in the terminal takes the mouse, Shift+right click opens it, as in Konsole (#684).
- **Pull requests of a session.** An agent's PR panel lists the pull requests its session opened, under "From this session" (#696).
- **Gemini in auto mode.** Settings › Agents chooses how Gemini starts: Default, Sandbox + auto (`--sandbox --mode auto`, which keeps its questions working) or Sandbox + skip. **Restart with…** offers the same choice (#699).

## Fixes

- A Codex question shows the agent as waiting on you until it is answered (#697).
- The PR & CI panel follows the folder the agent is in now, not the one its shell started in (#703).
- Claude Code's `[Image #N]` and other CLI links are clickable in Trame shells on Linux too (#707).
- Suspending an agent turns off its mouse tracking, so the shell no longer prints escape codes on clicks (#695).
- Codex resumes in the same tab after **Update now** (#702), and stays open while it writes a handoff (#701).
- A board card's project chip shows the project's logo (#686).
- **Desktop app (built from source):** a click goes only to the topmost element under the pointer, and key presses still reach the app from inside popovers (#698).

## Other

- wasmtime 50.0.5, for RUSTSEC-2026-0691 (#705), and dependency updates (#694, #706).
