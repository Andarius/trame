---
title: "v0.41.0 — A Repos view for waves, and bots Slack labels as agents"
sidebar:
  label: "v0.41.0"
---

Bot Slack apps ask for the scope that makes Slack label them as agents, and the GPUI desktop app, built from source, gains a Repos view for waves with live PR and CI state.

## Fixes

- **Bots are agents in Slack.** The Slack app manifests from `tramecli bot slack` and the app's "create app" link ask for `assistant:write`, the scope Slack needs to label an app as an agent. An existing bot app gets the label once its manifest gains the scope and it is reinstalled (#618).

## Desktop app (built from source)

The GPUI desktop app (`crates/trame-desktop`) is not a download yet: it is built from source on Linux, with its plugins composed in (`crates/trame-desktop/docs/PLUGINS.md`).

- **Wave Repos view.** The Wave panel opens on a Repos tab when a wave spans several repos: one line per repo in release order, with its PRs' live state and CI checks (read through `gh` or `glab` every 60 s), its next step and what merged today. A CI pill opens the checks, failed first, with **Copy failures** for an agent. The `Repo` column and repo sections are described in `tramecli db` (#620).

![Wave Repos view](https://raw.githubusercontent.com/Andarius/trame/2b2681b8d63212bf508ade3f55287fd9d5d02d61/docs/wave-repos.gif)

- **Close a section's agents.** Right-click AGENTS or a project group to close its sleeping agents or all of them, or SHELLS to close every shell with no agent; each asks first and lists what it closes (#612).
- **Launcher actions.** The desktop entry offers **Agents window** and **Bots window** in a launcher's or task manager's menu (#617).
- **Tool panel slides over.** A tool window of the Agents view's right stripe slides over the terminal instead of resizing it; the pin still docks it. The context ring toggles the Session window (#614).
- **Tab strip for folder-only agents.** An agent with no card and no project shows its folder's project tabs, as the sidebar lists it (#615).
- **Drag a tab-less agent.** Dropping a sidebar agent that has no tab onto a pane splits it into that pane (#616).
- **Helpers installed.** The install, and **Update now**, ship `tramecli`, `agent-relay` and `trame-sandbox-relay` next to the app, so sandboxed bots, the managed agent relay and presence hooks work (#613).
- **Sharp small pictures.** Images painted far below their size, such as bot pictures in the sidebar, are downsampled instead of aliased (#619).

## Other

- Capture scripts refuse to start KWin on the desktop's own session, which left Alt+Tab broken until the next login (#611).
- Dependency updates (#621).

## Upgrading

- No protocol change: the hub needs no redeploy.
- The macOS app and the AppImage update themselves; deb and snap installs get a link to the release.
- A desktop app built from source updates itself with **Update now**.
