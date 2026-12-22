---
title: "v0.49.0 — Bots on a schedule, and agents that talk to each other"
sidebar:
  label: "v0.49.0"
---

Bots start on a schedule or a GitHub or GitLab webhook, a map shows which agents wait on each other, and Ctrl+P puts title matches first. Any agent restarts from its menu, and a fork comes back after a relaunch.

**Upgrading:** the sync protocol is unchanged (13), so machines can update one at a time. Bot webhooks received through the hub need the hub updated first.

## Features

- **Bot schedules and webhooks.** A bot runs on a cron schedule, or when GitHub, GitLab or any service calls its webhook, with filters by event, author and branch and a log of deliveries. The hub can receive webhooks for a machine that is offline; signing secrets stay on your machine (#737).
- **Bot instructions.** Each bot has its own standing instructions, passed as the provider's system prompt (#736).
- **Agent relay in the agents list.** See which agents are waiting on another's answer, and open a map of who talks to whom with the thread beside it (#739). **Deliver** hands waiting messages to an idle agent in one click (#742).

![The agent relay map](https://raw.githubusercontent.com/Andarius/trame/bc63023c/docs/agent-relay-map.png)

- **Restart an agent.** **Restart** in an agent's menu exits it and resumes the same conversation in the same shell. Gemini keeps its flag picker as **Restart with…** (#757).

![Restart in an agent's menu](https://raw.githubusercontent.com/Andarius/trame/bc63023c/docs/agent-restart.png)

- **Forks.** Pi sessions can be forked too (#751), and an attached Claude fork shows as an agent, with its PRs, runs and follow-ups (#749).

![A forked Pi session](https://raw.githubusercontent.com/Andarius/trame/bc63023c/docs/pi-fork.png)

- **Better search in Ctrl+P.** Title matches come before matches in the text, which show an excerpt, and Tab switches between scopes (#754).
- **Find in a page.** Ctrl+F (⌘F on macOS) finds text in a page and steps through the matches (#735).

![Finding text in a page](https://raw.githubusercontent.com/Andarius/trame/bc63023c/docs/page-find.gif)

- **Project views as tabs.** Time, Timeline and Graph sit next to Overview at the top of a project's page (#745).

![A project's page with its view tabs](https://raw.githubusercontent.com/Andarius/trame/bc63023c/docs/project-page-command-sheet.png)

- **Stacked PRs.** The PR & CI panel shows a stack as a ladder, with the checks of each PR inline (#743).

![A stack of PRs with its checks](https://raw.githubusercontent.com/Andarius/trame/bc63023c/docs/pr-stack-ladder.png)

- **Tidier agents list.** Repo folders fold on click (#741), and suspended agents have their own section among older ones (#740).
- **Archive from the CLI.** `tramecli archive session` archives an agent session, like **Close & archive** (#746).
- **View usage.** Diagnostics lists how often you use each view, and the ones you never open. The counts stay on your machine (#734).

## Fixes

- A shell showing a Claude fork attaches to it again after Trame relaunches or the machine reboots, instead of coming back as a plain shell. It can also be suspended (#756).
- A Gemini agent goes back to idle after `/compact` (#755).
- A Pi agent shows its state, model and name (#733).
- PR & CI lists only the PRs a session opened or linked, not every one it mentioned (#744).
- The agents list stays up when agent-relay is missing or fails (#748).
- The month's pace in Insights stays on one line (#750).

## Other

- The bundled agent-relay is v0.3.0 (#748).
- Dependency updates (#731, #732, #752, #753) and a docs screenshot (#747).
