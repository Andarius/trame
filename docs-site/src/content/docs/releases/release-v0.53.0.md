---
title: "v0.53.0 — Windows you can tell apart"
sidebar:
  label: "v0.53.0"
---

Each pop-out window shows its project on its taskbar icon, and a tag's menu opens where you clicked.

## Features

- **Each window shows its project in the taskbar.** On Linux, a pop-out window's icon carries a project's logo in the corner: its own project, or the first by name for the window of every agent. The Bots window shows a bot, and a project without a logo shows its first letter on its colour. A new logo shows without reopening the window (#830).

![Six Trame windows in a taskbar: the main one, two projects, the bots, every agent, and one agent on its own](https://raw.githubusercontent.com/Andarius/trame/715e5b6e/docs/window-icons.png)

## Fixes

- **A tag's menu opens next to its tag in a pop-out window.** It could open in the window's top-left corner, away from the tag you clicked (#829).

![Before, the colour menu in the window's corner; now, above or under its tag](https://raw.githubusercontent.com/Andarius/trame/715e5b6e/docs/tag-menu-window.png)

## Upgrading

- The sync protocol is the same (13), so machines can update one at a time and the hub needs nothing.
- On a panel that groups windows, pop-out windows no longer fold under Trame's icon: each has its own.
- The AppImage keeps one icon for every window, as it does not install Trame's launcher. macOS is unchanged.
