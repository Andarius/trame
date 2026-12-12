---
title: "v0.42.0 — Restart Gemini with its flags, and the Agents window's full list"
sidebar:
  label: "v0.42.0"
---

The GPUI desktop app, built from source, restarts Gemini with the sandbox and permission flags you pick, lists the Agents window's agents as the sidebar does, and groups agents by story.

## Desktop app (built from source)

The GPUI desktop app (`crates/trame-desktop`) is not a download yet: it is built from source on Linux, with its plugins composed in (`crates/trame-desktop/docs/PLUGINS.md`).

- **Restart Gemini with other flags.** Right-click a Gemini agent › **Restart with…** (R) to stop it, even while it waits on a permission prompt, and resume the same conversation with `--sandbox` and/or `--dangerously-skip-permissions`. The shell keeps those flags across suspend and relaunch. Settings › Agents gets a **Gemini sandbox + skip permissions** toggle for the default, which only the old web UI had (#630).
- **The Agents window lists agents as the sidebar does.** The Agents window, and a project's own window, show the sidebar's list scoped to their agents: repo folders, the older fold, forks and subagents, pins, the row menu and the grouping options. A row reveals its shell in that window (#629).
- **Group agents by story.** The sidebar's grouping menu adds **Story**, a section per story with the ones that need you first, and **Project › story**, each project's agents folded by story (#624).

## Other

- Dependency updates (#625, #626).

## Upgrading

- No protocol change: the hub needs no redeploy.
- The macOS app and the AppImage update themselves; deb and snap installs get a link to the release.
- A desktop app built from source updates itself with **Update now**.
