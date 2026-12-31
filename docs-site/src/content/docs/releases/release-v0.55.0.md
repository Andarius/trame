---
title: "v0.55.0 — Group your due todos, and move a terminal's agent to another machine"
sidebar:
  label: "v0.55.0"
---

The Due list groups by repo, story or tag, and an agent in a terminal goes to another machine from its menu.

## Features

- **Group your due todos.** The Due list groups by project, repo, story, tag or date, with repos or stories nested under their project. Click a group's name to hide its todos: it stays hidden after a restart, and **Mark done** never touches hidden todos (#860).

![The Due list by repo, by story, by tag, and with groups folded](https://raw.githubusercontent.com/Andarius/trame/946ec7b7/docs/due-groups.png)

- **Continue on another machine from a terminal.** A Claude Code or Codex session in a terminal now goes to another of your machines from its right-click menu. The agent leaves the shell only once you confirm. **Open in agent view** now takes Codex and Antigravity too (#856).

![The menu of a terminal, the dialog with what travels, then the session continued on the other machine](https://raw.githubusercontent.com/Andarius/trame/946ec7b7/docs/move-from-terminal.gif)

## Fixes

- **Tables in every message of a run.** A message written before a command, or still being written, shows its tables and links instead of raw pipes and addresses, for Claude Code, Codex, Antigravity, Mistral Vibe and Pi (#859).

![A run's steps before and after: raw pipes, then a table with links](https://raw.githubusercontent.com/Andarius/trame/946ec7b7/docs/agent-run-table.png)

## Other

- The bot sandbox documentation covers Mistral Vibe and Pi (#861).
- Dependency updates (#857, #858).

## Upgrading

- The sync protocol is the same (13), so machines can update one at a time.
- To continue a terminal's agent on another machine, only the machine it leaves needs this version.
