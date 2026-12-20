---
title: "v0.48.0 — Project pages, and agents you can park"
sidebar:
  label: "v0.48.0"
---

Each project gets its own page with its insights and settings, suspended agents keep their screen until you press Enter, and agents can move between projects with a drag. Config exports without its secrets.

**Upgrading:** this release changes the sync protocol (13). Update the hub first, then every machine that syncs with it.

## Features

- **Project pages.** A project's page is a wide, configurable sheet of its insights and settings (#724). Its time views live there now, and the global Insights is a one-screen overview across projects (#729).
- **Suspended agents keep their screen.** A suspended agent's last screen stays in its pane, dimmed, with a card to resume or close it. Opening the pane no longer wakes it: Enter or **Resume** does, and the agent picks up right under its old screen (#727).
- **Suspend idle agents.** A project's header menu suspends all its idle agents at once (#723).
- **Move an agent to another project.** Drag it onto another project in the sidebar (#719).
- **Usage limits.** The agents column's footer opens your plan limits per tool, Claude, Codex and GLM included (#722).
- **Archive sessions.** **Close & archive** archives a session, natively for Codex and Antigravity (#725).
- **An All tool window.** Follow-ups, Runs, PR & CI and Session in one panel (#720). The PR & CI panel has a compact view, filters by state, logos and avatars (#712).
- **Agent per project.** New terminal remembers the agent you use in each project, synced per user through the hub, and searches past sessions (#709, #710).
- **Richer agent questions.** Agents can pair a diagram, table or diff with choices, ranking or free text in the Agents view (#728).
- **Portable config.** Settings, board rules and bots export and import without their secrets, which now live in `~/.config/trame/secrets.json` (#717). Bots keep their Slack setup and secrets across machines, keyed by name (#726).

## Fixes

- Bots can use any provider, ACP ones included (#716).
- A Vibe handoff target starts past its trust and permission prompts (#715).
- An agent with a long folder name keeps its state whole (#704).

## Other

- Dependency updates (#713, #714, #721).
