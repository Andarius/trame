---
title: "v0.50.0 — Run agents on your other machines"
sidebar:
  label: "v0.50.0"
---

Agent View runs on your other machines can now be driven, started and moved, not only watched. A laptop can hand its work to a machine that stays on, and sleep.

## Features

- **Drive a run on another machine.** On that machine, set **Your other machines** to **Control** in Settings › Agents, then prompt, answer, stop and resume its runs from here. **Take over** moves the keyboard from one window to the other. Off stays the default (#759).

![Driving a run on another machine](https://raw.githubusercontent.com/Andarius/trame/caca0fd4/docs/remote-control.png)

- **Start an agent on another machine.** Pick the machine in **New terminal**, then one of the folders it allows. The agent works in the real folder, still asks before risky actions, and can't start in a mode that approves everything. A setting on the machine can force the sandbox (#764).

![Starting an agent on another machine](https://raw.githubusercontent.com/Andarius/trame/caca0fd4/docs/remote-start.png)

- **Continue on another machine.** In a run's ⋯ menu, this moves a Claude Code or Codex conversation to another machine with the unpushed and uncommitted work of its folder. Nothing is pushed to git, and the folder here stays as it was. If the move fails, the agent resumes here (#768).

![Choosing the machine a run continues on](https://raw.githubusercontent.com/Andarius/trame/caca0fd4/docs/remote-move.png)

![A run that continues on another machine](https://raw.githubusercontent.com/Andarius/trame/caca0fd4/docs/remote-moved.png)

- **Agents can start agents on your other machines.** Ask any of them to "spawn 10 agents on `<machine>` to do X". Claude Code, Codex, Gemini, Vibe and Pi can all be started, and all can start the others. Each agent works in a worktree of its own, and approvals stay yours. The commands are `tramecli agent start`, `read`, `send` and `machines` (#779).
- **A new session of the same agent.** Ctrl+N (⌘N on macOS) starts another session of the focused pane's agent, on the same account and in the same folder.

![A new session of the same agent](https://raw.githubusercontent.com/Andarius/trame/caca0fd4/docs/new-session-same-agent.png)

- **An agent's last screen comes back.** After a relaunch, an agent's tab shows its last output again behind the Resume bar, instead of a blank screen.

![An agent's last screen after a relaunch](https://raw.githubusercontent.com/Andarius/trame/caca0fd4/docs/agents-restored-screen.png)

- **A plugin can run as its own program.** Trame starts it, restarts it when it crashes and undoes an update that doesn't start, so the app is no longer rebuilt for it. `just plugin-install ../<plugin>` installs one; the plugins built into Trame keep working (#771).

![The Kubernetes plugin running as its own program, on sample data](https://raw.githubusercontent.com/Andarius/trame/eab6dee6/docs/plugins-own-process.png)

## Fixes

- **Sync no longer stops after you pick an agent for a project.** Since v0.48.0 that could block a device's whole sync. Redeploying the hub fixes it for the versions already installed, and what was waiting is then sent (#778).
- A fork has its own menu, and closing it stops it and takes it off the list.

![The menu of a forked agent](https://raw.githubusercontent.com/Andarius/trame/caca0fd4/docs/agents-fork-menu.png)

- Dragging the agent on screen onto the panes puts it beside the one shown before it, instead of doing nothing (#769).

![Dragging the selected agent beside the one shown before it](https://raw.githubusercontent.com/Andarius/trame/8a3216dc/docs/agents-drag-beside.png)

- **Forks are labelled.** A fork that a Claude session starts itself says "fork" and shows its age (#769).

![A fork started by the session, and its card](https://raw.githubusercontent.com/Andarius/trame/8a3216dc/docs/agents-fork-label.png)

- The Deliver button says "Sent" until the agent reads the message (#769).
- Codex keeps the model and effort it was started with, instead of its own defaults (#779).
- A page mirrored from a ticket reads "TICKET" instead of "USER STORY" (#771).
- A suspended agent moves to the suspended section at once (#762).
- An agent no longer waits on a relay message whose recipient ended (#766).

## Other

- The hub's public links and the Telegram Mini App are routed over HTTPS through Traefik (#767).
- `hub/deploy-node.sh` installs Trame without a window on a server, so agents can run there (#764).

## Upgrading

- The sync protocol is the same (13). Redeploy the hub (`just db-deploy <host>`) and update every machine to drive, start or move runs.
- To let your agents start others, refresh their skills: `tramecli setup --claude --codex --gemini` (`--codex` also covers Pi and Vibe) (#779).
- A move needs a checkout of the same repo and a signed-in CLI on the other machine.
