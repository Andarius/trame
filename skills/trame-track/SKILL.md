---
name: trame-track
description: Log, update, pause, block, complete, archive, list, or read coding-agent work sessions in Trame. Use when the user invokes $trame-track, asks to track or archive the current Claude Code, Codex or Antigravity session, save a next step, update its Trame status, list open Trame sessions or due todos, or pastes a Trame card link to read.
allowed-tools: Bash(tramecli:*), Bash(pwd), Bash(git branch:*), Bash(git remote:*)
---

# Track in Trame

If the user asks for a page, document, note, plan, or write-up rather than a
session card, use `$trame-page` instead.

Trame tracks work as a board of projects, stories, and session cards. The writer
is the `tramecli` binary: it posts to the running app, else to the Trame hub when
one is configured (a box with no app), else queues to an offline outbox. It reads
`CODEX_THREAD_ID` (Codex) or `CLAUDE_CODE_SESSION_ID` (Claude Code) automatically so
the card can resume this exact session. One session + story = one card: every branch
and PR you ship on that story lands on the same card, so track after each PR instead
of worrying about duplicates. A different story is the only thing that starts a new card.

Interpret an optional first argument as the action:

- Empty or `log`: status `active`.
- `todo`, `paused`, `blocked`, or `done`: use that status; treat the remaining text as a note.
- `list`: run `tramecli list` (filter with `-q`, syntax in `tramecli query`). Do not write.
- `due`: run `tramecli due` (`--late`, `--within N`, `-q` on the todo's card) for todos past or near their due date. Do not write.
- `show <id or Trame URL>`: run `tramecli show` to read one card (fields, specs, worklog) or page. Do not write.
- `archive [id]`: run `tramecli archive session [id]` to archive this (or the given) agent session and close its Trame shell or run (once idle for the caller's own session, immediately for another or asleep one). Refuses while a linked card is still open — track the card `done` first (or pass `--force`); `--restore` unarchives. See `tramecli archive --help`.

For tracking actions:

1. Run `tramecli track --help` for the writer contract and the field conventions.
2. If your prompt names an existing Trame card (a card id or a Trame link, e.g. from a
   dispatcher), pass it as `card`: this session adopts that card, so its updates, Resume
   and live presence follow you. Do it on your first track, before working. Otherwise
   pick the story first: run `tramecli stories -q "<topic>"` and reuse the open story
   that fits; name a short new topic only when none does.
3. Read the current working directory and Git branch, compose every field from THIS
   conversation (do not ask the user), and pipe one JSON object to `tramecli track`.
   If the output has a `story:` line naming a better existing story, re-track with it.
   A session started from another one to do part of its card (a fork, a side session)
   adds `links: [{"page_id": "<that card's specs_page_id>"}]`, so Trame nests it under
   that card in Working now.
4. Write the spec page when the writer contract (Specs, in that `--help`) says so,
   with the session id from the writer output (`tramecli page`, see its `--help`).
5. Report one line from the writer output: tracked/queued, title, status, the
   `next_step` you wrote, and the card's desktop link `trame://card/<id>` (not the
   `http://127.0.0.1` URL, which opens a browser). When the user asks to see the card,
   open it in the desktop app with `tramecli open <card id or URL>` (see its `--help`).
   Relay any `Rule "…"` line of the output verbatim: it is a warning from the user's
   status rules (WIP limit, no reopening); the card was still saved.
