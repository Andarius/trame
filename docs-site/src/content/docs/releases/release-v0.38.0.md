---
title: "v0.38.0 — Bots view and Slack setup from the terminal"
sidebar:
  label: "v0.38.0"
---

Bots get a view of their own, a bot's Slack app is set up from the terminal and its Slack thread shows the agent at work, and Settings is organized by task.

## Features

- **Bots view.** Bots leave the Agents column for their own rail item: a column with All bots and each bot's state and last run, and a main pane for the overview, a bot's page and its runs. The rail icon shows an amber count when a bot's run waits on you and a green dot while one works (#575).
- **Slack from the terminal.** `tramecli bot slack <bot>` creates a bot's own Slack app from its manifest and connects it, asking for the app-level token, the bot token and who may ask (#572).
- **The agent at work in Slack.** While a bot works, its Slack card shows what it is doing, its latest reply and the requester's picture, and Stop is a message under the card. Apps installed before this release show the picture once reinstalled with the `users:read` scope (#572).
- **Settings by task.** Settings pages follow tasks (Appearance, Terminals, Agents, Keymap, then sync, folders, embeds, plugins and About), every row saves as you change it, and a search finds any setting or action with Ctrl/⌘+, (#574).
- **Old agents fold.** In each project, agents idle for over a day fold into one row at the bottom of the project; Settings › Agents › Fold idle agents after sets the cut-off (#576).
- **Follow-ups keep the conversation.** A Claude agent's follow-up starts as a fork of its conversation, on the agent's account (#566).
- **Follow-ups progress.** The Follow-ups window's header shows how many follow-ups are done ("2/5"), with one notch per item; hovering it lists the done ones (#577).
- **Other devices fold.** The "On <device>" and "Outside Trame" sections fold like project groups, and a folded device still counts the agents that wait on you (#573).
- **Shell limit.** Settings › Terminals › Open shells at most sets the limit: 32 by default, from 8 to 256 (#570).
- **+ in the agents' window.** The agents' own window has a + beside its AGENTS header (#568).

## Fixes

- **Open in agent view.** It finds `claude` behind a shell function, and when the run can't start, the shell resumes the conversation instead of losing it (#567).

## Other

- serde_json 1.0.157 security update (#565).
