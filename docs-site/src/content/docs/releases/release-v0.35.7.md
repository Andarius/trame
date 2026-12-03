---
title: "v0.35.7 — Keymap and pinned tabs"
sidebar:
  label: "v0.35.7"
---

Remap every shortcut in Settings › Keymap, pin terminal tabs, and closing a tab no longer stops its agent.

## Features

- **Keymap.** Settings › Keymap lists every app, tab and terminal shortcut by action: search by name or by pressing keys, add or remove shortcuts, with a warning when two actions share one (#524).
- **Pinned tabs.** Right-click a terminal tab to pin it: it comes first, shows in every project, and Close others / left / right leave it alone (#523).

## Fixes

- **Agents keep running.** Closing a tab only hides an agent's shell; it stays in the sidebar, where a click brings its tab back (#515).
- **Card tabs.** Clicking the active card tab again goes back to its card (#516).
- **Wide tables.** A wide table in a card's specs stays inside the card instead of spilling under the sidebar (#517).

## Other

- Packages ship third-party licence notices and the AppImage's LGPL source offer (#458).
- Dependency updates (#513, #514, #518, #519, #520, #521).
