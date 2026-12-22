---
title: "v0.45.0 — Hand off to another agent, and watch your other machines"
sidebar:
  label: "v0.45.0"
---

An agent can hand its work to another agent CLI, agents and shells move between windows by drag, and Agent View runs on your other machines show up and can be watched live.

## Features

- **Hand off to another agent.** **Hand off to…** (`H`) in an agent's right-click menu asks the idle agent to write a handoff document (goal, state, changes, next steps, constraints, gotchas, commands). The agent you pick then starts on it in a new shell, on the same card and project: Claude Code on any account, Codex, Pi, Gemini or Vibe, with the last one you picked listed first. The original agent then exits with its own command (`/exit` or `/quit`). A row under it shows the handoff writing, waiting on you, done or failed, with a ✕ to stop waiting and ↻ to retry a failed start. The new agent's row shows "from" with the logo of the agent it took over from (#683).

![Hand off to another agent](https://raw.githubusercontent.com/Andarius/trame/9765088b/docs/shell-handoff.gif)

- **Agent View runs on your other machines.** Agent View runs on your other devices are listed under **ON <DEVICE>** with an "agent view" tag, showing only the name of their folder. The hub now only shows you your own devices (#670). Opening one watches it live, read-only, once that machine allows it in Settings › Agents (#677).

![Watching a run on another machine](https://raw.githubusercontent.com/Andarius/trame/9765088b/docs/remote-watch.png)

- **Bots by project.** A bot can be assigned to a project. The Bots column and the All bots overview group bots by project; without an assignment, a bot belongs to its folder's project (#674).

![Bots grouped by project](https://raw.githubusercontent.com/Andarius/trame/9765088b/docs/bots-by-project.gif)

- **Slack mentions bring their conversation.** A bot mentioned in a thread gets the thread's earlier messages; a mention at the top of a channel gets its last 15 messages (#668).
- **Updates from a private release repo.** Update checks and downloads use a GitHub token from `TRAME_UPDATE_TOKEN` or `updateToken` in `settings.json`, so a composed build with a private plugin can update itself (#676).

## Desktop app

- **Drag between windows.** An agent or shell moves from one Trame window to another by dragging its row or its tab: between agents windows, or to and from the main window (#685).

![Drag an agent into another window](https://raw.githubusercontent.com/Andarius/trame/9765088b/docs/drag-between-windows.gif)

- **What's new, larger.** The carousel fills the window, so full-window screenshots and GIFs are readable (#675).
- **Fixes.**
  - The agents, shell and Bots windows reopen at launch, holding their shells (#681).
  - Resuming an agent and **Update now** keep working after Trame is reinstalled or updated in place (#680).
  - A `codex` started by hand in a shell is listed among the agents, with its session's name (#682).
  - **Restart with…** and **Suspend** keep Gemini's shell open (#687).
  - Windows of the **Update now** install show Trame's icon on Wayland (#672).
  - The macOS app draws its text again, as in v0.44.1 (#678).

## Other

- Hub API documentation for the per-user fleet (#673).

## Upgrading

- No protocol change: a 0.45.0 client syncs with the 0.44 hub. Redeploy the hub (`just db-deploy <host>`) for the per-user fleet and to watch runs on your other machines.
