---
title: "v0.46.0 — Vibe in your shells, and forking Codex"
sidebar:
  label: "v0.46.0"
---

A Vibe started in a Trame shell is listed among the agents, and a Codex conversation can be forked from Trame. Codex agents also show their follow-ups and whether they are working.

## Features

- **Vibe in your shells.** A `vibe` run in a Trame shell is listed among the agents with its session's title, which follows a `/rename`. It can be suspended and resumed (`vibe --resume`) like the other agents, and it comes back when Trame restarts. Sessions of Vibe 3.2 are found through the lock its app server holds; those of older versions still through their folder. The run form also saves Vibe's permission mode: Ask (the default), Accept edits, Smart approve or Auto approve (#690).
- **Fork a Codex conversation.** **Fork** in a Codex agent's right-click menu, and starting a follow-up, open a new shell on `codex fork <id>`, in the folder the shell is in now. After a `/fork` inside Codex, the agent's row follows the new conversation and its name (#689).
- **Codex follow-ups and state.** A Codex agent shows the follow-ups of its last reply, which ones it has done since, and whether it is working or done, read from its session file. Turns that write megabytes keep their state (#689).

## Fixes

- **Suspend** no longer stops a Codex agent in the middle of a turn (#689).
- A shell started on `vibe` closes after its `/exit`, as it does for the other agents (#690).

## Other

- CI runs cargo-deny without Docker Hub (#692).
