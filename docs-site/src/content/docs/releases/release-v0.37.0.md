---
title: "v0.37.0 — Agent tool stripe and Claude accounts"
sidebar:
  label: "v0.37.0"
---

See what each agent is doing from a tool stripe beside its terminal, give the agents a window of their own, and run Claude Code on several accounts.

## Features

- **Tool stripe.** A stripe on the right of the Terminals view opens one tool window at a time, docked beside the terminal on a wide screen or over it on a narrow one: the agent's follow-ups in full with their progress (a click starts one), its runs, its branch's PR with each CI check, its session and its card. A ring under the stripe shows how full the agent's context is. Ctrl/⌘+] toggles the window and Esc closes it (#552).
- **Runs at a glance.** Hovering a subagent, /advices run, worker or fork under an agent shows its models, effort, state and prompt; the Runs window lists them all with a count of the live ones (#552).
- **Agents in their own window.** Drag the Agents icon of the left rail out of the window to move every agent to a window of their own (#560).
- **Several Claude Code accounts.** Sessions started with another `CLAUDE_CONFIG_DIR` (any `~/.claude-*` login) are detected, imported, counted and resumed on the right account. A colored dot marks a non-default account; Settings › Agent view names and colors each one (#557).
- **Resume in Trame.** Resume opens a Trame terminal by default and switches to it (#561).

## Fixes

- **Windows reopen.** A project's agents window and popped-out shells reopen after a restart or an update (#548).
- **Follow-ups mid-turn.** An agent's follow-ups stay listed while it works on them (#549).
- **Left-over agents.** Idle agents with follow-ups waiting over a day stay in their project's section; the AGENTS header counts them (#559) and fits the 240px sidebar when an agent needs you (#563).
- **Resumed sessions' project.** A resumed shell lands in its folder's project instead of "No project" (#561).

## Performance

- **Faster Agents view.** A shell's terminal opens on first show, not on mount: with 30 shells, switching into Agents drops from about 1.8 s to 0.45 s in the desktop app (#551).

## Other

- TLS uses rustls' aws-lc-rs provider, which offers post-quantum key exchange first (#556).
- wasmtime 50.0.4 security update and dependency updates (#553, #555, #556).
