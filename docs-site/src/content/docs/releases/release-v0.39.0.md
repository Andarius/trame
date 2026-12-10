---
title: "v0.39.0 — Artifacts, Wave, and Gemini through Antigravity"
sidebar:
  label: "v0.39.0"
---

Agents publish artifacts, HTML apps that keep every version and save their own state; a page's database can pilot a multi-PR initiative as a wave; Gemini runs through Antigravity (`agy`); and the shell takes its colors from your terminal.

## Features

- **Artifacts.** An agent publishes a self-contained HTML app with the `trame_artifact` MCP tool or `tramecli artifact`, and each publish adds a version. The Artifacts rail item lists them; the viewer has a version picker, Restore this version, and copies `trame://artifact/<id>` links (#582, #586, #587).
- **Artifact storage and HTTP.** An artifact saves its state with `window.trame.storage`, shared by all its versions, and calls HTTP APIs with `trame.fetch` through Trame, to the hosts in Settings › Artifacts › Allowed hosts. A new public host shows Allow / Deny first (#587, #588).
- **Wave.** A database on a page becomes a wave when it has a `Stage` select and a `Depends on` relation to itself. The page's Wave toggle opens a side panel that reads it live: merged count, the next action, the critical path, the stages and the dependency graph, in a narrow, wide or full-screen layout (#589).
- **Gemini through Antigravity.** `agy`, labeled Gemini, replaces the deprecated `gemini` CLI: its sessions show in Agents › Recent and All sessions, a running one reports its state and model, and a saved shell reopens with `agy --resume` (#579).
- **Gemini in Agent View.** An idle or fresh Gemini terminal opens in Agent View like a Claude one. Settings › Agents › Default permission mode sets each agent's starting mode, and an opt-in setting runs Gemini sandboxed with permissions skipped (#584, #585).
- **Shell colors.** The shell uses the JetBrains terminal's 16 ANSI colors, in a dark and a light set that follow the app's theme. Ghostty's colors apply when its config sets some; otherwise, on Linux, the colors of Konsole's default profile apply (#571, #597).
- **Performance recording.** Settings › Diagnostics › Record performance timings (or `?perf=1`) writes navigation and input timings to `<data dir>/perf/*.jsonl`, and every API response carries `Server-Timing` (#550).
- **Bot picture at creation.** The New bot form's Look menu has Upload picture… (#581).
- **Connect an existing Slack app.** `tramecli bot slack <bot> --app <A…>` connects an app that already exists, such as one kept from a deleted bot, instead of creating one (#599).
- **Ctrl+` goes back.** From the Agents view, Ctrl+` returns to where you were in one step (#580).

## Fixes

- **Agents grouped by repo.** Worktrees, including deleted and scratchpad ones, show under their repo in the Agents column (#591).
- **Shortcut hints.** Hints show this OS's keys (Ctrl+Shift+P on Linux and Windows, ⌘⇧P on a Mac) and follow your remaps (#583).

## Other

- The GPUI desktop app moves into the repository as `crates/trame-desktop`; it is not shipped yet. The Tauri app, which releases ship, becomes `crates/trame-desktop-old` (#595, #596).
- A perf suite (`just e2e-perf`, CI job `e2e-perf`) replays real navigation on a large seeded workspace in Chromium and WebKit, against budgets (#550).
- Dependency updates (#554, #590, #592, #593, #594).

## Upgrading

- **Protocol 11:** redeploy the hub first (`hub/deploy.sh`), then update every install.
- The macOS app and the AppImage update themselves; deb and snap installs get a link to the release.
