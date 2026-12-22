---
name: trame
description: Entry point for Trame (the local session tracker) — routes /trame <anything> to the right trame-* skill (track, page, watch, plan review/done), else queries the board, sessions, worklogs, pages and user databases directly. Also starts agents (Claude Code, Codex, Gemini, Vibe, Pi) on the user's other machines and follows them ("spawn 10 agents on <machine> to do X"). Use for any Trame request or pasted Trame link.
---

# Trame

## Routing

`/trame <args>` is the generic entry point. Pick the first match, invoke that skill with the
same args, and let it drive — don't redo its work here (if it isn't installed, `tramecli <cmd> --help` covers it):

| The ask / args | Skill |
|---|---|
| ask a visual question in the desktop Agents view | use [Questions in the native Agents view](#questions-in-the-native-agents-view) below |
| a bare card link (`?card=` / `?session=`) or card id | `trame-track` to adopt it, name the agent session after the card (a rename tool if your client has one, else end your first reply with `/rename <short-card-slug>` for the user), then **start working**: read its spec and next step (`tramecli show <id>`) and do the first open item, no confirmation. Scope is the card's open todos: do only what they ask, nothing beside them; anything else you spot (bug, refactor, follow-up) goes on the spec page as a new todo, not done, unless the user asks. Each todo you start: re-track with `links: [{"page_id": <specs_page_id>, "anchor": "<todo text>"}]` so the todo shows you live; tick it on the spec page (`tramecli page`) once its change is pushed with a PR open (ops steps: once applied), adding any leftover as a new todo. A code todo that builds on this card's still-open PR in the same repo goes on a stacked PR (`gh stack`, one layer per todo; `gh-stack` skill); independent todos branch off the default branch; ops todos need no PR |
| track / log / pause / block / done / archive session / next step / list open sessions | `trame-track` |
| watch / follow / answer comments on a page | `trame-watch` |
| address the feedback on the current plan | `trame-plan-review` (if installed) |
| mark the current plan done | `trame-plan-done` (if installed) |
| a page link (`?page=` only), or create / publish / update / comment on a page, note, plan, write-up | `trame-page` |
| any other task or external link (Sentry issue, ticket, error, request) | do the work, track it with `trame-track` (full URLs in `summary` and specs render as chips), and write the spec page: goal, cause, what was ruled out, open todos. If the project files to an external tracker through a plugin (`GET /api/plugins`, then `GET /api/plugins/<id>/settings` → `projects[].tagLabel`), give the story a brief and that `<id>:<product>` tag; ask which product if unclear. A production incident (Sentry `environment=production`, a prod alert) also gets the `hotfix` tag on the card (`tags`, keep existing ones) |
| start, follow or message agents on another machine ("spawn 10 agents on <machine> to …") | `tramecli agent --help`, then `tramecli agent machines` and `tramecli agent start`; give each agent a distinct task, tell the user the run ids, and report back from `tramecli agent read … --wait`. Approvals are the user's to give, in Trame |
| anything else (board questions, cross-referencing, user databases, reports) | stay here — data access below |

No args: show the open sessions (Recipes) and stop.

## Questions in the native Agents view

In the desktop Agents view, try `/trame ask me to rank PRs, Follow-ups and Files`
in Claude Code or `$trame ask me to rank PRs, Follow-ups and Files` in Codex.
Use the client's question tool if available. Keep each question distinct and
readable on its own. Use ordinary options as the items, with short
unique labels and helpful descriptions. Append a newline and `trame-question:`
followed by compact JSON to the **first option description only**. Never print the
marker in chat. Use this format only in the native Agents view. Other clients can
show this metadata, so use plain questions there.

Pass this example in the `questions` array of Claude's `AskUserQuestion`. For
Codex's `request_user_input`, add an `id` and omit `multiSelect`. The user sees
two annotated rows with three placement buttons each.

```json
{
  "header": "Sidebar",
  "question": "Where should each section of the right sidebar go?",
  "multiSelect": false,
  "options": [
    { "label": "PRs", "description": "Review links\ntrame-question:{\"version\":1,\"display\":{\"type\":\"annotated\",\"target\":\"Right sidebar\",\"rows\":[[\"PRs\",\"Review links\"],[\"Follow-ups\",\"Open tasks\"]]},\"interaction\":{\"type\":\"zones\",\"zones\":[\"Pinned\",\"Collapsed\",\"Hidden\"]}}" },
    { "label": "Follow-ups", "description": "Open tasks" }
  ]
}
```

Use `version: 1` and either or both fields below. Keep JSON under 4096 characters,
with 2–8 items subject to the tool's own limits. Use plain text, labels up to 96
characters, at most 8 rows and single-line cells up to 160 characters.

- `display` supplies context independently of how the user answers. Choose
  `{"type":"annotated","target":"Right sidebar","rows":[["PRs","Review links"]]}`
  for a numbered diagram, `{"type":"table","columns":["Rule","Total"],"rows":[["Exact","$81"],["Ignore case","$90"]]}`
  for 2–5 columns, or `{"type":"diff","before":"old","after":"new"}` for up to 8 lines
  and 800 characters on each side.
- `interaction` defaults to `{"type":"choice"}` with the tool's selection mode.
  Use `{"type":"text"}` to show just a reply field below the display,
  `{"type":"rank"}` to order all items, or `{"type":"zones","zones":["Pinned","Hidden"]}`
  to place each item into one of 2–4 distinct zones.

Expect a JSON string containing `type`, `selected` (labels in selection order)
or `items` (each with `label` and `zone`), and an optional `note`. Always accept
plain text as a standalone answer. Unsupported layouts fall back to ordinary options.

# Trame data access

Trame is a local-first session tracker. Everything is a local HTTP API — no auth, JSON in/out.

## Finding the API

```bash
PORT=$(jq -r .port ~/.local/share/trame/port.json)   # random per launch
curl -s http://127.0.0.1:$PORT/api/status
```

If the port file is missing or the request fails, the app isn't running: reads are
impossible, and writes should go through the outbox writer instead (see Writes).

## Read endpoints

| Endpoint | Returns |
|---|---|
| `GET /api/status` | `{nodeId, remote, lastSync, version, dataDir, desktop}` |
| `GET /api/board` | everything at once: `{projects, stories, sessions, pages, statuses}` |
| `GET /api/sessions/<id>` | one card resolved: project/story **by name**, branch, PR, next_step, `specs_page_id` + read-only `specs` markdown (rendered from the spec page), `links`, `activity` (worklog, newest first; `?events=N`) |
| `POST /api/sessions/<id>/specs-page` | find-or-create the card's spec page (a subpage of its story) → `{page_id}`; write specs by updating that page |
| `GET /api/sessions/<id>/events` | worklog `[{at, kind, summary}]` (kind: log, import, …) |
| `GET /api/pages` | page tree (flat list; `parent_id`, `kind: project\|story\|page`) |
| `GET /api/pages/<id>` | one page with content blocks and its sessions |
| `GET /api/udb` | user databases `[{id, name, icon, row_count}]` |
| `GET /api/udb/<id>` | `{db, properties, rows}` — `rows[].vals` keyed by property id, `derived` holds formula/rollup values |
| `GET /api/reports` | published exploration reports |
| `GET /api/import/claude?days=7` | Claude Code transcripts grouped by repo (preview only, writes nothing) |

A Trame URL the user pastes carries the ids in its query string: `?card=<id>` (legacy
`?session=<id>`) is the card, `?page=<id>` a page. `story=`, `view=`, `q=`, `full=` are UI
state (filters/layout) — ignore them. Read the card
with `GET /api/sessions/<session id>` — that one call is what the drawer shows.

Session fields worth knowing: `status` (todo|active|paused|blocked|done), `next_step` (for a
blocked session this states the blocker), `client_id`/`page_id` (join against
`board.projects` / `board.stories` — `page_id` can point at any page in the tree),
`repo_path`, `branch` (latest) and `branches` (every branch the card shipped, newline-separated;
`pr_url` holds its PRs the same way), `last_touched`.

## Recipes

Open sessions with their project, grouped:

```bash
curl -s http://127.0.0.1:$PORT/api/board | jq -r '
  (.stories | map({key: .id, value: .title}) | from_entries) as $proj
  | .sessions[] | select(.status != "done")
  | "\(.status)\t\($proj[.page_id] // "—")\t\(.title)\t→ \(.next_step // "")"' | sort
```

What is blocked and why:

```bash
curl -s http://127.0.0.1:$PORT/api/board \
  | jq -r '.sessions[] | select(.status == "blocked") | "\(.title): \(.next_step)"'
```

Find a session by title, then read its worklog:

```bash
ID=$(curl -s http://127.0.0.1:$PORT/api/board | jq -r '.sessions[] | select(.title | test("ftp"; "i")) | .id')
curl -s http://127.0.0.1:$PORT/api/sessions/$ID/events
```

## Writes

Prefer the tracking writer over raw POSTs — it composes the payload correctly and queues
to the offline outbox when the app is closed: `tramecli track` (see `tramecli track --help`,
or route to `trame-track`). To close and archive an agent session once its card is done,
use `tramecli archive session [id]` (`tramecli archive --help`).

Raw endpoints exist (`POST /api/sessions` upserts the open card of the agent session + story, else
repo + any of its branches,
`POST /api/sessions/<id>/status`, `POST /api/sessions/<id>/events` for a worklog line)
but only work while the app runs. Never POST `/api/sessions` with an explicit `id`
unless intentionally bypassing the card matcher (that's the Claude-import path).
