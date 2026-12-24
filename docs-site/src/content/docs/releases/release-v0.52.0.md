---
title: "v0.52.0 — Agents that answer each other"
sidebar:
  label: "v0.52.0"
---

An idle agent wakes up when another one writes to it, a run on another machine can come to this one, and a sandboxed bot uses `gh` or Sentry without ever holding their token.

## Features

- **Idle agents wake up for messages.** When another agent writes to it over agent-relay, an idle agent gets a one-line notice typed into its prompt within seconds. It waits while the agent works, shows a question or holds text you typed, and wakes an agent 12 times an hour at most. This works for Claude Code, Codex, Gemini, Mistral Vibe and Pi; **Settings → Terminals → Wake agents for messages** turns it off (#813, #820).

![The notice in an idle agent, and the setting](https://raw.githubusercontent.com/Andarius/trame/a62bc962/docs/agent-relay-wake.png)

- **Act on a question nobody read.** **Awaiting reply** gains two actions: **Send to…** asks another running agent, whose answer goes back to the agent that asked, and **Dismiss** hides the question on this machine (#809).

![Dismiss and Send to… on an unanswered question](https://raw.githubusercontent.com/Andarius/trame/a62bc962/docs/agent-relay-question.png)

- **Continue a remote run on this computer.** **⋯ → Continue on this computer** brings a run from another of your machines here, with its conversation, its unpushed commits and its uncommitted files in a new worktree. The folder on the other machine stays as it is (#826).

![The dialog, then the banners while it waits, once it moved, and when it couldn't](https://raw.githubusercontent.com/Andarius/trame/a62bc962/docs/remote-bring-back.png)

- **Tools for a sandboxed bot, without their token.** A bot can use `gh`, Sentry, Grafana or a program of your own while its sandbox only holds a placeholder: Trame puts the real token in on the way out, for the hosts you chose. Set them up from the **Tools** chip on the bot's page or with `tramecli bot tool`; a tool whose hosts you don't know yet lists the ones the sandbox blocked (#810, #818).

![Adding a tool to a bot and picking its hosts](https://raw.githubusercontent.com/Andarius/trame/a62bc962/docs/bot-tools.gif)

- **A model and an effort for each agent of a bot.** A run on any agent starts on the pair you chose for it in **Settings → Run defaults**; a run on another agent than the bot's own used to start on that agent's defaults (#816).

![Choosing a model and an effort for two agents of a bot](https://raw.githubusercontent.com/Andarius/trame/a62bc962/docs/bot-agent-defaults.gif)

- **Pick the model and effort from Slack.** One tag takes any of the three: `@ada [agent=codex model=gpt-6.2 effort=high] review the diff`. `@ada help` replies with the usage and starts nothing, and a run that cannot start says why in Slack (#805).
- **Slack setup for a new or an existing app.** It starts by asking which one you have. When Trame holds the workspace's configuration token, it creates the app in one click (#807).

![Slack setup, for a new app then an existing one](https://raw.githubusercontent.com/Andarius/trame/a62bc962/docs/bot-slack.gif)

- **Sections in the bots list.** **New section** adds one of your own; drag bots onto it, or right-click a bot to move it (#811).

![Bots in sections](https://raw.githubusercontent.com/Andarius/trame/a62bc962/docs/bots-sections.png)

- **Open a bot's live run from its page.** The `N running` and `needs you` chips open the run, or list the runs when there are several (#804).

![The chip opens the live run, or a menu of them](https://raw.githubusercontent.com/Andarius/trame/a62bc962/docs/bot-live-chip.gif)

- **Tags on agent rows.** An agent's row shows its card's tags, and right-click → **Tags…** adds, colours or removes them (#812).

![Tags on agent rows and their menu](https://raw.githubusercontent.com/Andarius/trame/a62bc962/docs/agent-tags.png)

- **An `/advices` run sits under the subagent that asked it.** It was listed beside the subagent, as if the main agent had asked (#814).

![An /advices run under its subagent](https://raw.githubusercontent.com/Andarius/trame/a62bc962/docs/nested-advices.png)

## Fixes

- **Agents are told apart by name everywhere.** The tabs over split panes show the conversation's name instead of `platform : claude`. A conversation without a title, as Pi's usually are, shows the start of its first prompt in the sidebar and on its tabs (#817, #819).

![Five untitled agents in one folder, named by their first prompt](https://raw.githubusercontent.com/Andarius/trame/a62bc962/docs/untitled-agents.png)

- **One tab per conversation.** Resuming a conversation that is already open shows its tab instead of starting a second agent on it, for Claude Code, Codex, Gemini and Mistral Vibe. After a restart, the agents list keeps its order for tabs saved before v0.51.0 too (#802).

![The agents list before and after a restart](https://raw.githubusercontent.com/Andarius/trame/a62bc962/docs/agents-restart-one-tab.png)

- A finished Slack run no longer counts against the bot's 4 open runs, which made the fifth mention fail (#805).
- Vibe finds its browser sign-in on a server set up with `hub/deploy-node.sh` (#815).
- The fold arrows of the agents list are level with their label (#806).

## Other

- The app bundles agent-relay v0.5.0, which keeps unread messages across a restart and lists Pi agents (#801, #820).
- Dependency updates (#803, #808).

## Upgrading

- The sync protocol is the same (13), so machines can update one at a time and the hub needs nothing.
- To continue a remote run on this computer, both machines need this version (#826).
- On a server, run `hub/deploy-node.sh <host>` again for the Vibe sign-in fix (#815).
