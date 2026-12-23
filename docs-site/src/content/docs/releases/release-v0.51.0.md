---
title: "v0.51.0 — Bots that follow the conversation"
sidebar:
  label: "v0.51.0"
---

A bot hears the replies in its Slack thread, reads the alerts above a mention, and lists everything that reached it. Agents that need you gather in an inbox, and the agents list groups by tag.

## Features

- **A bot follows its Slack thread.** A thread reply that mentions nobody reaches a bot's own app when it answers the bot: the last message before it from someone else is the bot's. The bot also reads the text of attachments in the conversation before a mention, such as an alert's body, and says so when Slack refuses it that conversation (#796).
- **Pick the agent from Slack.** A tag anywhere in the message picks the agent of its run: `@ada [agent=vibe] summarize the README`. The `with codex:` prefix still works (#797).
- **Incoming.** A bot's page lists every event that reached it, newest first, with what the bot did with it: started, ignored, rejected, duplicate or skipped. Until now a mention that started nothing left no trace (#798).

![The Incoming tab of a bot](https://raw.githubusercontent.com/Andarius/trame/cbf6f8a6/docs/bot-incoming.gif)

- **Webhooks over Tailscale Funnel.** A bot webhook can get a public address straight to this machine, without a hub. A bot at its 4 open runs makes room for a new event by stopping the longest idle run that a webhook or schedule started, and a `push` tells the bot its branch, author and last commits (#772).

![Turning on Funnel for a webhook](https://raw.githubusercontent.com/Andarius/trame/cbf6f8a6/docs/bot-webhook-funnel.gif)

- **Bots in a window of their own.** Drag the **Bots** rail icon or one bot out of the window, or click the pop-out button next to **+**. Closing the window brings the view back (#781).

![The Bots view in its own window, in front of the main one](https://raw.githubusercontent.com/Andarius/trame/cbf6f8a6/docs/bots-window.png)

- **An inbox of the agents that need you.** It gathers requests, failed runs and unread replies. `Ctrl/⌘+Shift+K` finds an agent, folded groups included (#773).

![The inbox lists two agents waiting on a permission](https://raw.githubusercontent.com/Andarius/trame/cbf6f8a6/docs/agents-inbox.png)

- **Group agents and the board by tag.** The agents sidebar gets one section per tag, and **New section** keeps one listed while empty. Dropping an agent on a section puts that tag on its card. The board's **Group by** gains **Tag** too (#792).

![Agents grouped in tag sections](https://raw.githubusercontent.com/Andarius/trame/cbf6f8a6/docs/tag-sections.gif)

![Board lanes by tag](https://raw.githubusercontent.com/Andarius/trame/cbf6f8a6/docs/tag-sections-board.png)

- **Detach a fork.** **Detach to top level** (`D`) in a Claude fork's menu lists it as an agent of its own; **Move back under its agent** undoes it (#787).

![The fork's menu, then the fork listed as an agent of its own](https://raw.githubusercontent.com/Andarius/trame/cbf6f8a6/docs/agents-detach-fork.png)

- **The agent view has the terminals' side panel.** An agent view run shows its follow-ups, links and changes there, and a follow-up can go to the message box (#774).

![Two follow-ups of an agent view run, both added to the message box](https://raw.githubusercontent.com/Andarius/trame/cbf6f8a6/docs/agent-view-side-panel.png)

- **Zoom one window.** `Ctrl` `+` / `-` / `0` size the terminals of the current window only, and each window keeps its size after a restart (#788).

![Three windows, each with its own text size](https://raw.githubusercontent.com/Andarius/trame/cbf6f8a6/docs/terminal-zoom-per-window.png)

## Fixes

- **Every agent tab comes back after a restart.** Tabs past the terminal limit (32 by default) were lost for good. The sidebar keeps its order, and each window reopens on the tab that was in front (#786).

![After a restart, the sidebar keeps its order and the split its shown tab](https://raw.githubusercontent.com/Andarius/trame/cbf6f8a6/docs/agents-reopened-in-order.png)

- **Installing Trame on a server works the first time.** `hub/deploy-node.sh` builds everything it copies and names a missing package. A new device's first sync is faster, and a sync no longer fails with "hub cursor did not advance" (#782).
- Gemini finds its sign-in on a server set up with `hub/deploy-node.sh` (#795).
- `tramecli agent read` says when an agent on another machine failed, with the reason, and exits 1 (#785).
- A selected fork is highlighted in the agents list (#780).

![A selected fork, before and after](https://raw.githubusercontent.com/Andarius/trame/cbf6f8a6/docs/fork-selected.png)

- A menu opened in a pop-out window lands in the right place (#770).
- Agent logos have no faint square around them on a HiDPI screen (#799).

## Other

- The docs site has one sidebar tree, a filter to find an error message on a page, and diagrams for bot webhooks (#790). The Hub API page is split into a reference and a guide to other machines (#794).

![Bot webhooks with the new sidebar and the checks a delivery passes](https://raw.githubusercontent.com/Andarius/trame/cbf6f8a6/docs/docs-sidebar-diagrams.png)

## Upgrading

- The sync protocol is the same (13), so machines can update one at a time. Redeploy the hub (`just db-deploy <host>`) for the sync fix (#782).
- A bot's Slack app created before this release lacks the message events, and maybe the history scopes: run `tramecli bot slack <bot> --update`, then reinstall the app when its page opens (#796).
- To read a failed agent on another machine, that machine needs this version too (#785).
- On a server, run `hub/deploy-node.sh <host>` again for the Gemini sign-in fix (#795).
