---
title: "v0.54.0 — Images for your agents, and windows that keep their layout"
sidebar:
  label: "v0.54.0"
---

A message to an agent can hold images, a project's window keeps your tabs and splits, and Vibe and Pi bots run in the sandbox.

## Features

- **Images in a message to an agent.** Paste screenshots into the message box of the agent view, or pick image files: up to 6, for Claude Code, Codex, Antigravity, Mistral Vibe and Pi, on this machine or another one. Each has a number, and a click on **#2** writes `[image 2]` in your text (#836, #837).

![Three images in a message, one named by its number, two seen large, then sent](https://raw.githubusercontent.com/Andarius/trame/701a7156/docs/agent-images.gif)

- **Up and Down bring back your prompts.** In the same box, **Up** on the first line brings back what you sent in the conversation, and **Down** on the last line returns to your draft (#846).

![Up and Down in the message box](https://raw.githubusercontent.com/Andarius/trame/701a7156/docs/agent-prompt-recall.gif)

- **Copy what a run says.** A run's prompt, its reply and every code block have a **Copy** button (#833).

![Copy on a prompt, on a reply, then on a code block](https://raw.githubusercontent.com/Andarius/trame/701a7156/docs/agent-run-copy.gif)

- **Drop a pane's tab on the tab row.** A tab nested in a pane becomes a tab of its own where the bar shows it. An agent dragged from the sidebar drops there too (#834).

![A pane's second tab dragged onto the tab row](https://raw.githubusercontent.com/Andarius/trame/701a7156/docs/drag-tab-out.gif)

- **A project fills its window's taskbar icon.** On Linux, the project's logo or first letter takes most of the icon, with Trame's logo as a small mark. A window with one agent is a narrower card with an arrow (#840).

![Six Trame windows in a taskbar](https://raw.githubusercontent.com/Andarius/trame/701a7156/docs/window-icons.png)

- **Vibe and Pi bots run in the sandbox.** The bot gets a Mistral or Z.AI API key as a tool. The sandbox only holds a placeholder: Trame puts the real key in on the way out (#824).

![A Vibe bot gets a Mistral API key as a tool, then reads Sandboxed](https://raw.githubusercontent.com/Andarius/trame/701a7156/docs/bot-agent-key.gif)

- **Create a bot's Grafana token in one click.** The `gcx` tool can make its own read-only token with your `gcx` login, from the tool's setup or with `tramecli bot tool <bot> gcx --mint`. Trame also finds tool programs installed outside your `PATH` (#835).

![Creating a bot's Grafana token from its tool setup](https://raw.githubusercontent.com/Andarius/trame/701a7156/docs/bot-tool-mint.gif)

- **The hub answers on more addresses.** `TRACKER_ADDRESSES` in the hub's `.env` lists names and IPv4 addresses, such as `tailscale`, so a laptop on another network keeps its sync and remote control. Run `hub/deploy.sh` after changing it (#853).

## Fixes

- **Agents keep their tabs and splits between windows.** Moving a project's agents to a window of their own, closing that window, and bringing back a single agent all keep the layout. Agents used to come back in one pane (#852).

![Before and after: moving a project's agents to a window and back](https://raw.githubusercontent.com/Andarius/trame/701a7156/docs/popout-layout.png)

- **A closed tab stays closed in a project's window.** The agent keeps running in the window's list, and a click there opens its tab again. Closed tabs used to come back within seconds (#854).

![Before, the closed tabs back in the window; now, only the tab that was kept](https://raw.githubusercontent.com/Andarius/trame/701a7156/docs/window-close-tabs.png)

- **Long values stay inside a run's card.** A long path or tool name wraps instead of running over the terminal, and the card stays open when you move into it quickly (#839).

![A run's card before and after](https://raw.githubusercontent.com/Andarius/trame/701a7156/docs/agents-run-card.png)

- **Efforts for every agent of a bot.** **Settings → Run defaults** lists the efforts of Antigravity, Mistral Vibe and Pi, and keeps Claude Code's full model list after a sandboxed run (#832).

![The form with versions and a thinking level for Mistral Vibe](https://raw.githubusercontent.com/Andarius/trame/701a7156/docs/bot-agent-defaults.gif)

## Other

- A documentation page on the bot sandbox (#845).
- Dependency updates (#841, #842, #843, #844, #847, #848, #849, #851).

## Upgrading

- The sync protocol is the same (13), so machines can update one at a time.
- Images for an agent on another machine need this version on both machines.
