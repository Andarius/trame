---
title: "v0.40.0 — A self-updating desktop app, and a terminal limit on awake shells"
sidebar:
  label: "v0.40.0"
---

The terminal limit counts only awake shells, and the GPUI desktop app, built from source, runs on its own and updates itself.

## Fixes

- **Terminal limit counts awake shells.** Settings › Terminals' limit, now "Awake shells at most" (32 by default), no longer counts tabs whose agent is suspended or not resumed since launch, so a restart that restores many tabs leaves room for new shells. Waking a sleeping tab is never refused (#609).

## Desktop app (built from source)

The GPUI desktop app (`crates/trame-desktop`) is not a download yet: it is built from source on Linux, with its plugins composed in (`crates/trame-desktop/docs/PLUGINS.md`).

- **Standalone.** It runs on Trame's data without the Tauri app installed, opens `trame://` links, and backs the data up before a new build's first start (#600).
- **Updates itself.** When Trame or one of its plugins has a newer release, **Update now** rebuilds the app at that release with its plugins and installs it; **Restart** starts the new build (#601).
- **Close sleeping shells.** Right-click the AGENTS header to close every sleeping shell or every shell, after a confirmation that lists them (#607).
- **Section icons.** The AGENTS, RECENT and BOTS headers start with an icon (#608).
- **New terminal.** The dialog preselects the project you picked last and shows its error, such as the terminal limit, at the top (#606).

## Other

- Dependency updates, including a security fix in the `url` crate (#602, #604).

## Upgrading

- No protocol change: the hub needs no redeploy.
- The macOS app and the AppImage update themselves; deb and snap installs get a link to the release.
- A desktop app built from v0.39.0 is rebuilt by hand once (`crates/trame-desktop/docs/PLUGINS.md`); from v0.40.0 on, it updates itself.
