---
title: "v0.36.0 — Agent view and bots"
sidebar:
  label: "v0.36.0"
---

Run Claude, Codex, Antigravity and Mistral Vibe in Trame's own agent view, set up bots that answer from Slack, and suspend idle agents to free memory.

## Features

- **Agent view (beta).** Pick it per agent in Settings › Agent view: Trame runs the agent itself and shows its conversation, with permissions, questions and plans to answer as buttons (#465, #470).
- **Terminal ↔ agent view.** Hand a conversation between a terminal and the agent view either way; runs come back after a restart. "Open in agent view" is in a Claude row's menu (#471, #540).
- **More agents.** Codex runs in the agent view over `codex app-server`; Antigravity and Mistral Vibe over ACP (#472, #531).
- **Run inbox and relay.** Hooks, other runs and `tramecli agent` can message a run, and a run can listen on the agent relay, now bundled (#480, #481).
- **Bots.** Start agents from Slack, hooks or the app. Each bot gets a page with its wiring, a four-week overview of all bots, its own folder when it has none, a choice of how each run starts, and optionally its own Slack app. Bots are set up in place, answer Slack with the agent's reply and can also run Antigravity or Pi (#494, #502, #506, #507, #542).
- **Past sessions.** A past session shows its full conversation history (#448), and All sessions has a parked filter whose Copy all copies the parked sessions' resume commands (#460).
- **Suspend agents.** Suspend idle agents to free their memory and resume them on demand; programs that report how to restart themselves (OSC 7577) resume too (#533, #541).
- **Agent menu.** Right-click an agent row for one menu with pin, link, fork, open in agent view, stop, suspend and close, each with its shortcut (#535).
- **Follow-ups waiting.** An idle agent whose last reply left follow-ups shows a copper ring and a copper "N left" (#544).
- **Calmer toolbars.** Sessions and databases put their view tabs and one Display menu (filter, sort, group, chart, columns) on a single row; buttons, focus rings and segmented controls share one scale (#526, #527, #538).

## Fixes

- **New terminal search.** Search finds the projects' listed repos and recent sessions' folders, drops deleted folders and puts the exact name first (#530).
- **Suspended rows.** A suspended agent with follow-ups keeps its count visible (#536).
- **Advisor logos.** The neon and glm advisors show the Antigravity and pi logos (#534).
- **New checkouts.** A new checkout's story follows `TRACKER_CLIENTS` before Side-projects (#528).

## Other

- pglite stays below 0.6 while the native app ships PostgreSQL 18 (#537).
- Dependency updates (#539).
