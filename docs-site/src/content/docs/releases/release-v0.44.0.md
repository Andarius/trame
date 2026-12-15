---
title: "v0.44.0 — The GPUI app is Trame everywhere, and status rules"
sidebar:
  label: "v0.44.0"
---

The GPUI desktop app replaces the Tauri app: it is the macOS dmg and the Linux deb and AppImage. Status rules warn when a card crosses a WIP limit or moves back, idle agents can be suspended to free memory, and the hub runs only the Rust `trame-hub`.

## Features

- **Status rules.** Personal guardrails on card status: a **limit** counts the cards matching a board query (`project:soren status:active,paused,blocked`, limit 5) and a **transition** flags moves such as a closed card reopened. They only warn: the change saves and the response's `note` names the rule. Managed with `tramecli rules` (list, save, rm) (#652). An agent joining a card checks them too, and `tramecli presence --hook` prints the warning into the agent's context (#661).
- **Suspend idle agents.** Settings › Terminals › **Suspend idle agents** (Off by default; 30 min, 1 h, 4 h or 1 day) suspends an agent whose shell had no output and no typing for that long. It never suspends an agent that is working, waiting on you, or still running something it started, such as a background shell; the conversation resumes on a key press (#660).

## Desktop app

The GPUI app is now the packaged Trame on macOS (dmg, #645) and Linux (deb and AppImage, #646). It keeps the `trame://` scheme and the `~/.local/share/trame` data dir, so an installed Tauri app updates into it.

- **What's new after an update.** The first start of a new version opens a carousel of the release notes' screenshots and GIFs; the palette (`> What's new`) and Settings › About reopen it. GIFs now animate everywhere in the app (#644).

![What's new](https://raw.githubusercontent.com/Andarius/trame/745d942/docs/whats-new.gif)

- **Tool stripe in the Agents window.** The Agents window has the dock's tool stripe on its right edge: follow-ups, runs, PR and CI, session and card details for the agent shown (#662).

![Agents window tool stripe](https://raw.githubusercontent.com/Andarius/trame/9ed6bae049f642692937f532bbd6172826ffa43c/docs/pr-agents-tools.png)

- **Rich previews on macOS.** HTML and Mermaid blocks, artifacts and app pages render through a sandboxed WKWebView, as WebKitGTK does on Linux (#648).
- **GPUI 0.3.** The app runs on GPUI 0.3.0, which renders Linux through wgpu; text keeps its grayscale look (#643).
- **Fixes.** Programs suspended before a restart (Codex, Claude…) come back again (#664); a click into a terminal pane lets you type right away (#658); close confirmations show in the window that asked (#657); a reopened Agents window keeps its saved layout (#655); a `/fork` attached in a shell stays under the agent it was forked from (#656).

## Other

- The Tauri shell is removed (#646), and so is Bun: the app tooling runs on Node and npm (#649), and the hub runs only the Rust `trame-hub`, which now serves sync, websockets, usage and every link route (#650, #651).
- Dependency updates (#653, #654, #663).

## Upgrading

- **Protocol 12** (`status_rules`): redeploy the hub before updating the apps (`just db-deploy <host>`); a client on 0.44.0 can't sync with an older hub.
- A `pglite/` data dir that was never migrated to PostgreSQL is refused: run v0.19.x once first (#649).
- The Tauri app updates itself into the GPUI app on macOS and from the AppImage; deb and snap installs get a link to the release.
- A desktop app built from source updates itself with **Update now**.
