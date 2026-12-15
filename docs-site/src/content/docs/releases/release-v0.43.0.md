---
title: "v0.43.0 — Share an artifact by link, and agents that exit close their shell"
sidebar:
  label: "v0.43.0"
---

An artifact can be shared by a public, read-only link, and an agent that exits cleanly closes its terminal tab. The GPUI desktop app opens terminal links with one click, pins an agent first in its section and redraws far less.

## Features

- **Share an artifact by link.** `tramecli artifact share <id>` prints `<linkBase>/l/a/<token>`: anyone with the link sees the latest version and its saved state, read-only (`trame.storage` writes and `trame.fetch` reject). `tramecli artifact unshare <id>` revokes every link. The Rust hub serves the links; it stores only a hash of each token (#641).
- **An agent's clean exit closes its shell.** Quitting an agent (`/exit`) ends the shell Trame opened for it, so its tab closes; a crash, Suspend or Restart keeps the shell (#633).

## Desktop app (built from source)

The GPUI desktop app (`crates/trame-desktop`) is not a download yet: it is built from source on Linux, with its plugins composed in (`crates/trame-desktop/docs/PLUGINS.md`).

- **Open a link with one click while a program has the mouse.** Settings › Terminals › **Open links with one click** (on by default) opens a link in a program that captures the mouse, like Claude Code fullscreen, without its own Ctrl+click (#638).

![Open links with one click](https://raw.githubusercontent.com/Andarius/trame/61450106c896e96f98a4912f0207ea84310c1338/docs/one-click-links.png)

- **Pin an agent first in its own section.** Right-click › **Pin in section** (⇧P) keeps an agent first in its project section, never folded with the idle ones; **Pin to top** is unchanged (#637).

![Pin in section](https://raw.githubusercontent.com/Andarius/trame/61338e6e9b71878d7a4a27d1b18ae95ff3c2c2b5/docs/pin-in-section.png)

- **Agent view runs list among the agents.** A run shows in its project and repo with the agents' grouping and sorting; right-click › **Continue in terminal** (T) resumes the conversation in a Trame shell (#632).

![Agent view runs among the agents](https://raw.githubusercontent.com/Andarius/trame/6a6511099c2baea4c12a41402d06c015910086e6/docs/agent-view-in-agents.png)

- **Less CPU while agents work.** Spinners and pulses redraw on a shared 10/s tick instead of redrawing the whole window every frame (#627).
- **Faster rebuilds.** A backend change no longer recompiles the GUI (#639), and **Update now** rebuilds only what changed (#636).
- **Fixes.** Saving settings no longer shows a JSON parse error, and jumping to a settings search hit and the Agents window's + button work again (#634); an `/advices` advisor is no longer listed a second time as a worker (#635).

## Other

- Dependency updates (#603, #605, #622, #640).

## Upgrading

- No protocol change.
- Artifact links need the hub redeployed (`just db-deploy <host>`): the Rust hub gets a public listener for `/l/a/*`, routed by Traefik next to the Bun one.
- The macOS app and the AppImage update themselves; deb and snap installs get a link to the release.
- A desktop app built from source updates itself with **Update now**.
