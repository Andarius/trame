---
title: "v0.35.7 — Pinned tabs"
sidebar:
  label: "v0.35.7"
---

Pin a terminal tab to keep it first and in every project; closing a tab no longer stops its agent.

## Features

- **Pinned tabs.** Right-click a terminal tab to pin it: it comes first, shows in every project, and Close others / left / right leave it alone (#523).

## Fixes

- **Agents keep running.** Closing a tab only hides an agent's shell; it stays in the sidebar, where a click brings its tab back (#515).
- **Card tabs.** Clicking the active card tab again goes back to its card (#516).
- **Wide tables.** A wide table in a card's specs stays inside the card instead of spilling under the sidebar (#517).

## Other

- Dependency updates (#513, #514, #518, #519, #520, #521).
