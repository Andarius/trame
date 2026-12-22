---
title: "Hub API server — design"
sidebar:
  label: "Hub API"
---

Status: **phases 1–7 shipped** (identity, change_log, API `/sync`, coexistence capture, WS nudges, direct-PG cutover, per-page ACLs) — only page-content CRDT (step 8) remains ·
Supersedes: laptops talking directly to hub Postgres over mTLS ·
Second opinions: Codex, Gemini, Vibe (all concur — see [Appendix](#appendix-second-opinions))

## Why

When this design started, Trame was local-first and **single-user**: each laptop ran a Deno app
over an embedded Postgres (PGlite) and synced to a hub via a custom last-write-wins (LWW) push/pull
that connected **directly to the hub's Postgres over mutual TLS**, with no application server.
Laptops now run the native app (Rust over a bundled PostgreSQL 18) against the API server below.

We want **multi-user live collaboration**: inline page comments shared between people (the
`page_comments` table already exists and already rides the sync), realtime push instead of the
15 s poll, and later **selective per-page sharing** with access control.

Every one of those lives on the server side of a line the current design doesn't have:

- **Authz** (selective sharing) — you can't enforce "you see only what's shared with you" when
  every laptop holds raw SQL access to the whole database. Postgres RLS *could* do it but is
  brittle, leaks details, and would make the sync protocol depend on subtle session state.
- **Realtime** — websockets/presence need a process that holds connections; Postgres isn't that.
  `LISTEN/NOTIFY` is one persistent DB connection *per listener* and scales poorly.
- **Identity & onboarding** — today a new person needs a client cert + the raw DB password +
  LAN/Tailscale. Accounts + tokens replace that.

**Decision: put a TypeScript API server on the hub in front of Postgres.** (Written for Deno; the hub later ran it on Bun and now runs a Rust port, `crates/trame-hub`.) Laptops sync through it;
it is the auth/authz boundary and the realtime fan-out. The mTLS-direct-to-PG model was a
transport hack for a single user; the API is the correct abstraction.

`LISTEN/NOTIFY` doesn't disappear — it stays useful **between Postgres and the API**, just not
between Postgres and laptops.

## Decisions (locked)

| Area | Decision |
| :--- | :--- |
| Hub | **API server** in front of Postgres (not raw PG access); Deno, then Bun, now Rust (`crates/trame-hub`) |
| Language | **TypeScript** — share `db/schema.sql`, row types, and the LWW module between client and hub |
| Sync | **Changeset-based** `POST /sync` (mutations up, changes down) — see [Sync protocol](#sync-protocol) |
| Pull cursor | **Server-issued opaque monotonic revision**, *not* client `updated_at` (client clocks are unsafe with multiple writers) |
| Offline | The local PostgreSQL stays the source of truth; a **push watermark** advances only on acknowledgement; the app works fully offline |
| Realtime | **WSS** carrying nudges only (data path stays HTTP `/sync`) — see [Realtime](#realtime-wss) |
| First feature | **Comments** — append-only, no LWW-clobber risk, highest value, exercises the whole gateway |
| Fallback | The existing periodic poll stays as the belt-and-suspenders path when the socket is down |

Non-negotiable: **never bundle transport migration + auth + ACLs + realtime + conflict-model into
one release.** Each is its own phase.

## Stack

Hand-rolled, not an off-the-shelf sync engine: Electric/PowerSync/Zero/Triplit each impose their
own conflict model or full-sync-over-the-wire, which fights the HTTP-data + WSS-nudge design and our
LWW. That also matches the repo's stated stance ("No PowerSync, no Electric"). Postgres logical
replication isn't a client-sync tool (no offline, no conflict resolution).

| Concern | Use | Note |
| :--- | :--- | :--- |
| HTTP routing + middleware | **Hono** | Auth/logging/error chain in front of `/sync` + the WS upgrade; `Bun.serve({ fetch: app.fetch, websocket })` |
| WebSocket | **Bun `server.upgrade`** | Built-in; re-check the token at the handshake |
| Postgres driver | **postgres.js** | Pure TypeScript, runs on Bun unchanged (not `@neondatabase/serverless`) |
| Payload validation | **zod** | Mutation/response schemas in `hub/api/schema.ts` |
| Auth | **opaque revocable session tokens** (argon2id passwords) | App-level authz; Postgres RLS only as defense-in-depth — not JWT+RLS |
| Change tracking | server `change_log` + monotonic revision cursor | Ordering authority; not client `updated_at` |
| TLS / deploy | **Bun terminates TLS + WSS itself** (`Bun.serve({ tls })`, reuse `gen-certs.sh`) | **No reverse proxy** on the LAN hub until it earns its place — cert rotation without app restarts, a shared `:443` for multiple services, or HTTP/3. Then **Caddy** (`tls internal` or the existing certs). nginx/HAProxy/Traefik don't fit a fixed single-service LAN hub. |

Second opinion (Vibe) independently reached the same build-vs-buy call and the same core stack.
A reverse proxy is deferred: the hub is a private-CA LAN box (no public DNS / port 80), so
auto-Let's-Encrypt — every proxy's headline feature — doesn't apply, and one Bun service can
terminate TLS+WSS on its own.

## Topology

```mermaid
flowchart LR
    subgraph laptop [Laptop — offline-capable]
        ui[React SPA] <-->|localhost HTTP + poll| app[native app]
        app <--> pgl[(local PostgreSQL 18<br/>source of truth)]
        app --- outbox[push watermark: rows not yet acked]
    end
    subgraph hub [Hub — home server]
        api[Bun API server<br/>auth · authz · fan-out] <--> pg[(Postgres 18)]
        api -. LISTEN/NOTIFY .- pg
    end
    app <==>|HTTPS POST /sync<br/>mutations up · changes down| api
    app <==>|WSS — nudges only<br/>page X changed| api
```

Two hops, deliberately different:

- **App ↔ hub API** (cross-machine): the hop that must become live. Changeset `/sync` over HTTPS +
  a WSS nudge channel.
- **Browser ↔ local app** (same machine): stays the existing poll (or a local push later). Never
  the bottleneck.

## Sync protocol

Local reads/writes never block on the network. Each pass pushes this node's rows changed since
its push watermark (`sync_state.last_pushed_at`), which advances only after the hub acknowledges
them, so a crash or failed pass re-sends instead of losing a write.

```text
POST /sync
{
  cursor,                       // opaque, server-issued; null on first sync
  mutations: [
    { mutationId, entity, id, op: "upsert" | "delete", value }
  ]
}

→ 200 {
  acknowledgements: [ mutationId ],      // applied
  rejectedMutations: [                   // surfaced, never silently dropped
    { mutationId, reason }               // e.g. "forbidden", "stale", "schema"
  ],
  changes: [
    { revision, entity, id, value | tombstone }
  ],
  nextCursor
}
```

Properties:

- **Idempotent pushes** — `mutationId` is stable; retrying a partially-applied batch is safe.
- **Per-mutation authz** — the server validates auth + page access on each mutation and can reject
  individual ones without stalling the queue (a batch of 10 with 2 forbidden acks 8, rejects 2).
- **Server revision, not client clock** — pulls resume from an opaque monotonic `cursor` the
  server issues from a change-log. Client `updated_at` and strict timestamp watermarks are unsafe
  once there are multiple writers; keep the LWW *envelope* (`origin`/`updated_at`/`deleted`) as the
  first protocol version, but the *ordering authority* is the server log.
- **Merge rule — two authorities** (resolves the old open question): server `rev` is the
  *delivery-ordering* authority; the LWW envelope `updated_at` is the *value-resolution* authority.
  On push the server assigns `rev`, checks authz, and applies the *same*
  `on conflict … where excluded.updated_at > …` rule the client uses today — sourced from the shared
  package. So an offline client with a genuinely newer `updated_at` still wins on value, but no
  client clock ever decides delivery order.
- **Rejected mutations are UI state** — the app shows "couldn't sync (forbidden/stale)", it does
  not discard the edit silently.
- **Project dedupe on push** — a node that hasn't pulled a project yet re-creates it by title
  (`resolveClient` is find-or-create against the local DB only). When a push contains a
  `kind='project'` page, the server merges live same-title projects into the earliest-seen one
  (first `change_log` rev; absent = older than the log horizon): references repoint, the loser is
  tombstoned, and the merge propagates as ordinary changes with `origin='hub'`.

The realtime channel never carries data — it only says "there are changes ≥ revision N"; the client
then does a normal durable `/sync`.

## Change-log & cursor

The server's `change_log` is one mechanism doing three jobs the sections above list separately — the
monotonic cursor, coexistence capture, and the WS-nudge source:

```sql
create table change_log (
  rev    bigint generated always as identity primary key,  -- monotonic, server-issued cursor
  entity text not null,        -- 'sessions', 'page_comments', …
  row_id uuid not null,
  op     text not null,        -- upsert | delete
  at     timestamptz not null default now(),
  actor  uuid,                 -- users.id; null during legacy coexistence
  source text                  -- 'api' | 'legacy-direct'
);
```

- **One `after insert/update/delete` trigger per synced table** appends a row *in the same
  transaction* as the mutation (atomic), then `pg_notify('changes', '')`.
- **Pull** = `where rev > $cursor order by rev limit $batch`, hydrate each `row_id` to its current
  state (coalesce repeats in a batch to the latest), tombstones for deletes, `nextCursor` = max
  `rev` served.
- **Coexistence capture** falls out for free: a legacy client writing over mTLS fires the same
  trigger, so the log stays complete through cutover.
- **Fan-out**: the API holds one `LISTEN changes`; on NOTIFY it pushes `{changed, minRevision}` to
  subscribed WS clients.
- **Compaction**: `where at < now() - interval '30 days'` is safe — poll + cursor self-heal; a
  device offline >30 d re-syncs from scratch.

## Usage across devices

Insights reads prompts and tokens from each machine's own Claude Code and Codex transcripts. To count every
machine, each app sends its daily totals to the hub outside the sync protocol, so adding this needed no
protocol bump:

- `PUT /usage` `{from, rows:[{d, p, r, a, m, prompts, tokens}]}` replaces the calling device's rows from
  `from` on. The app sends only the days that changed since its last push, at most every 15 minutes.
- `GET /usage?since=YYYY-MM-DD` returns the same user's other devices' rows; the caller's own are fresher
  locally.

Both are members only. The hub-only `usage_days` table holds counts, never transcript text, and is keyed by
device, day, project (`p`), repo (`r`), agent (`a`) and model (`m`).

## Agents on other devices

The sidebar's **ON** *device* sections list the agents running on the user's other machines: agents in a
Trame shell, and Agent View runs (tagged "agent view"). Like usage, this runs outside the sync protocol and
is never stored in a table:

- Every 5 s each app sends `POST /api/fleet` `{label, kind, agents:[…]}` and gets back the same user's other
  devices, `[{device, label, kind, at, agents}]`. The app's own `GET /api/fleet` serves that last answer.
- The hub keeps each device's last push in memory and drops a device 30 s after its last push, so a
  closed or asleep machine disappears from the others within 30 s. A hub restart empties the list until
  the next pushes.
- An agent keeps only these fields, each cut to a fixed length: `id`, `kind` (`run` for an Agent View run),
  `term`, `agent`, `name`, `title`, `waiting`, `card`, `project`, `busy`, `done`, `asleep`, `updated_at`.
  Anything else, a folder path included, is dropped. An Agent View run sends its folder's name as `title`.
  At most 50 agents per device are kept.
- `kind` is `laptop` (the machine has a battery), `server` (Linux with no display) or `desktop`.

Members only: the device's user comes from its token, and a device never sees another user's devices.

An Agent View run opens from the list: see [Run streams](#run-streams).

Limitations: a shell agent on another device is listed only. A new run starts only on the machine that runs it.

## Realtime (WSS)

WSS chosen over SSE (explicit call): a general duplex foundation for later presence/typing/cursors,
so we don't swap transports when those land. It carries **invalidation nudges** for sync, and the
**run streams** that let a member watch or drive an Agent View run on another of their machines (below).

```text
S→C  { type: "changed", minRevision }     // "pull to catch up"
C→S  { type: "hello", cursor }            // sent on (re)open — server streams missed nudges
      ping / pong                          // heartbeat
```

Because WSS bypasses the HTTP middleware chain, we own four things:

1. **Auth at the handshake** — re-check the token at `upgradeWebSocket`, reject *before* completing
   the upgrade. The one place not to let the boundary leak.
2. **Reconnect + backoff** — client-side (no free `EventSource` reconnect). Exponential + jitter.
3. **Catch-up on (re)open** — client sends its last `cursor`; server streams missed nudges, then
   goes live. A dropped socket loses no data — the next `/sync` reconciles regardless.
4. **Heartbeat** — ping/pong to detect half-open connections and defeat idle timeouts.

Nudge-only means correctness never depends on the socket; it only depends on `/sync`. The 15 s poll
stays as the fallback when the socket is down.

### Run streams

A window opens `/api/remote/<machine>/runs/<run>/ws` on its own app, with the same frames as a local
run's socket. The app relays it over its hub socket:

```text
viewer→S→target  { type: "stream.open", streamId, to, runId, role, epoch?, afterSeq? }   // S adds "from"
target→S→viewer  { type: "stream.frame", streamId, frame }   // attached, snapshot, event, lease, reply
viewer→S→target  { type: "stream.cmd", streamId, cmd }       // cmd: { commandId, epoch, kind, payload }
either→S→other   { type: "stream.close", streamId, reason }
```

- Only a member's machines join; the hub routes a stream only between machines of the same user, and
  answers `machine offline` for any other target.
- The target decides: its `remoteControl` setting is `off` unless set (Settings › Agents › Remote), and
  `off` closes the stream with `remote control is off on that machine`. `observe` lets a run be watched and
  answers every command with `accepted: false`, `watching only`. `control` lets it be driven. The target
  reads the setting for every command, and changing it closes the open streams, which reattach under the new one.
- One window drives a run at a time, by holding its writer lease. `role` asks for it: `writer-if-free` (opening a
  run) takes it only when no window holds it, `writer` (Take over) takes it from whoever does, and `viewer`
  watches. A lease is free again as soon as its stream closes. `writerOn`, in `attached`, `snapshot` and `lease`
  frames, names the machine that holds it, or is null for a window on the run's own machine.
- Commands are the local socket's (`prompt`, `answer`, `interrupt`, `stop`, `setMode`, `setModel`, `setEffort`),
  plus `restart`, which resumes a stopped run. `setMode` never switches a remote run to a mode that approves
  everything (`yolo`, `auto-approve`…): that is chosen on its own machine. A prompt sent from another machine
  carries its name in the transcript; the agent isn't told.
- A command runs once: sent again under the same `commandId`, it gets its first answer. The window sends an
  unanswered command again when it reattaches, and gives up 15 s after it was first sent.
- A remote snapshot keeps the latest 100 items; the rest count in `droppedItems`.
- Each socket has a 256-message queue. A viewer that falls behind loses its stream (`too slow`) and
  reattaches from a snapshot. A viewer holds at most 16 streams, a target serves at most 16.
- A machine that disconnects closes its streams on the other side (`machine offline`); nothing is queued
  for a machine that is away.

### Starting an agent on another machine

The New terminal dialog's **On** row lists the user's other machines from the fleet push, which carries each
machine's `control` setting. Picking one asks it what it offers, then starts the agent there and opens it here.
The app's routes need the terminal token (`x-trame-term`):

| Route | Answer |
|---|---|
| `GET /api/remote/<machine>` | `{ agents: [{ provider, label, account, refused }], folders: [{ path, remote, main? }], sandboxed }`; `main` is set on a worktree |
| `POST /api/remote/<machine>/runs` `{ cmdId, cwd, provider?, mode?, model?, effort?, account?, text?, worktree? }` | the run, as `POST /api/agent/runs` returns it, plus `branch`. `text` is its first prompt; `worktree` names a branch to make for it, in a new worktree beside the checkout |
| `GET /api/remote/<machine>/runs/<id>` | the run, plus `answer` (to the last prompt), `failed` (why that turn failed, else null), `waiting` (on an approval) and `queued` (messages); allowed from Watch up |
| `POST /api/remote/<machine>/runs/<id>/inbox` `{ cmdId, text }` | `{ queued }`; the message starts a turn once the agent is free |

A refusal is a `502` with `{ error }`. Both travel as one call over the hub sockets:

```text
caller→S→target  { type: "rpc.req", reqId, to, cmdId, op, params }   // op: machine.info, run.start, run.read, run.say, move.offer, run.adopt; S adds "from"
target→S→caller  { type: "rpc.res", reqId, result }                  // or error
```

- The hub answers `machine offline` at once for a machine that is away, belongs to another user, or leaves
  before it answered. A machine has at most 16 unanswered calls; the app gives up on one after 20 s.
- The target starts agents only under `remoteControl: "control"`, and only in a checkout of a project's repo, a
  worktree of one, or anywhere inside a folder of `remoteAllowedRoots`. Symbolic links are resolved first. It
  always refuses the home itself, a hidden folder of the home, a folder outside the home, and Trame's data.
- An agent started this way runs in the real folder and asks for approvals like one started on that machine. A
  mode that approves everything is refused, and Gemini's `skip` launch mode becomes `auto`.
- `remoteSandbox: true` runs these agents in the bots' sandbox instead (Linux, Claude and Codex): the folder is
  read-only for them. A machine that can't sandbox refuses the start.
- At most 30 agents started by other machines run on a machine at a time.
- A `run.start` with a `text` answers once the agent takes prompts, which can be after the app gave up on the call:
  send it again with the same `cmdId`. An agent that never gets ready is an error and leaves no worktree.
- `run.say` reaches only the agents started from another machine, and none in a mode that approves everything.
- `prompts: true` in `machine.info` says that machine knows `text` and `worktree`; an older one ignores them.
- The target keeps the result of a `cmdId` for 5 minutes: a retry returns the first run. A failed start is not
  kept, so a retry tries again.

Agents use the same routes through `tramecli agent machines`, `start`, `read` and `send` (`tramecli agent --help`),
so one can be asked to "spawn 10 agents on `<machine>` to do X", whichever agent it is and whichever it starts.

### Continuing a run on another machine

**Continue on another machine**, in an agent view run's menu, moves a Claude Code or Codex conversation with the
work of its folder. The other machine needs `remoteControl: "control"`, a checkout of the same repo (matched by
its git remote) in a folder it allows, and the agent's CLI installed and signed in.

| Route | Answer |
|---|---|
| `GET /api/remote/<machine>/move/<run>` | `{ here: { branch, commits, changed, added }, there: { checkout } }`; either is `{ error }` when it can't |
| `POST /api/remote/<machine>/move/<run>` `{ label?, text? }` | starts the move; `text` is the first prompt sent there |
| `DELETE /api/remote/<machine>/move/<run>` | calls off a move that still waits, or clears a failed one |

The run's `move` state says how far it is:

| `phase` | Meaning |
|---|---|
| `waiting` | the turn is running, or something waits on you: the move starts when that ends |
| `sending` | the agent is stopped here; its package goes to the hub |
| `starting` | the other machine was asked to go on with it |
| `moved` | the agent is ready there, as the run `runId`; this one stays stopped |
| `failed` | nothing runs there: the agent goes on here, and `error` says why |
| `unsure` | no answer for 3 minutes: the agent stays stopped here, and asking again is safe |

- **What travels:** the conversation, the commits the other machine doesn't have, and every uncommitted change,
  untracked files included. Ignored files (`.env`, installed packages) stay. Nothing is pushed to the git remote,
  and the folder here is left as it was.
- **Where it lands:** in a new worktree beside the checkout, on a branch of the same name (`-2`, `-3`… when taken),
  with the uncommitted changes uncommitted again. The agent is told its new folder with its next prompt.
- **Limits:** 50 MB of git work and 120 MB in all. A folder in the middle of a merge or a rebase is refused. So is
  a bot's run, and a machine that sandboxes remote agents. Git LFS files that were never pushed, changes inside a
  submodule and other repos nested in the folder don't travel.
- **Never twice:** the package's id is the `cmdId` of `run.adopt`, and is saved with the run it became, so a
  repeated request finds that run. A run on its way can't be closed, prompted or resumed. Resuming one that moved
  starts a second agent here; its conversation is then refused by the other machine rather than overwritten.

The package passes through the hub's memory only, for an hour at most and never into its database. These routes
take the machine's hub token:

| Route | Answer |
|---|---|
| `POST /api/handoffs?to=<machine>` with the package as the body | `201 { id }`; the hub holds 512 MB of packages at most |
| `GET /api/handoffs/<id>` | the package, for the machine it was sent to only |
| `DELETE /api/handoffs/<id>` | forgets it, for either machine |

#### A machine without a window

`hub/deploy-node.sh` installs the headless app on a Linux x86_64 server as the systemd user service `trame-node`:

```bash
hub/deploy-node.sh <ssh-host> --allow-control --root '~/Projects'
```

It is a device of its own, with its data in `~/.local/share/trame-node`. The agents' CLIs must be installed and
logged in there. Claude's interactive login expires: `claude setup-token` prints a long-lived token, to set as
`CLAUDE_CODE_OAUTH_TOKEN` with `systemctl --user edit trame-node`.

## Identity & auth

- **Accounts + tokens** replace per-laptop client certs for app-level auth. A device is still a
  device (`origin`/`NODE_ID` stays for LWW), but a **user** is a first-class account.
- **Author identity is a prerequisite for shared comments.** `page_comments` records only `origin`
  (the node), not a person — on a shared board every note would be anonymous. Add an `author`
  (user id) column + a display name, stamped on write. This is the first concrete schema change.

## Access control (later phase)

Selective per-page sharing is a filter on `/sync` (pull returns only rows the caller may see; push
validates page membership). Two realities to design around:

- **You cannot make an offline laptop forget** a page it already pulled — revocation is
  tombstones-on-reconnect (purge/mask locally), not DRM.
- **During coexistence**, capture changes with DB triggers so the change-log stays complete whether
  a write came from a legacy direct-SQL client or the API.

## Conflict semantics — the actual hard part

The risk is **not** the websocket. `pages.content` is **whole-document JSONB LWW**, designed for a
single user: two people editing the same page body will lose each other's work. Comment rows are
**append-only**, which is exactly why comments-first is safe. Live *page* co-editing eventually
needs block-level operations or a CRDT — and that is its **own** phase, never mixed with a transport
or auth change.

## Language & code sharing

Deno/TS end-to-end lets the hub import the same `schema.sql`, row codecs, LWW rules, and domain
types the client already uses — less semantic drift, one toolchain. But **extract a small versioned
`sync/protocol` package with runtime validation**; do not import the laptop app wholesale into the
server. Go is defensible only for a large, heavily-loaded service (premature); Python offers the
least reuse here.

## Migration plan

Incremental, feature-flagged, no big bang. The existing poll runs underneath the whole time.

1. **Identity & schema** — accounts/devices, workspace ownership, `page_comments.author`, explicit
   page-permission semantics. No transport change yet.
2. **Durable outbox + server change-log/revision** — add locally and on the hub while still on the
   15 s poll.
3. **API beside Postgres** — Deno API implementing *today's* full-row LWW behind a client feature
   flag (`syncViaAPI`, default off). Behaviour-identical; test with one user.
4. **Coexistence capture** — DB triggers record changes from both legacy clients and the API so the
   log is complete during the transition.
5. **WSS nudges** — add the socket; retain poll/reconnect catch-up as fallback.
6. **Cut over** — migrate every laptop, then **close the public Postgres port** and revoke laptop DB
   credentials.
7. **ACLs** — filter `/sync` by page sharing; revocation tombstones; RLS only as defense-in-depth.
8. **Page-content conflicts** — block-level ops/CRDT *before* advertising collaborative editing.

**Comments (append-only) are the first feature to ride the new path** — steps 1→5 deliver two
people live-commenting; board/pages/ACLs/CRDT are later, separate phases.

## Risks

- **Silent data loss** from multi-user LWW on `pages.content` — mitigated by comments-first and
  deferring co-editing to its own CRDT phase.
- **Sync-semantics drift** between client and server — mitigated by the shared, versioned protocol
  package with runtime validation.
- **Client lockout on schema bump** — version the protocol; server tolerates/negotiates older
  clients rather than 400-ing them into a stuck queue.
- **Partial push failures** — ack the good, reject the bad, surface rejects; never stall the queue.
- **WSS reliability** — reconnect/backoff + heartbeat + poll fallback.
- **WSS backpressure** — a slow/stuck client must not stall fan-out or grow memory unbounded; drop
  it to the poll fallback rather than buffer nudges. Safe because correctness only depends on
  `/sync`; just make the drop policy explicit.

## Decisions & remaining questions

Resolved:

- **Auth mechanism** — opaque revocable session tokens (argon2id passwords) + app-level authz; mTLS
  kept as a second accepted factor for legacy clients until cutover. OAuth/OIDC deferred until
  external users exist.
- **LWW-merge location** — the two-authority hybrid (see [Sync protocol](#sync-protocol)): server
  `rev` orders delivery, the LWW envelope resolves values, applied server-side from the shared
  package.
- **Workspaces** — **single shared workspace first**; add multi-workspace later behind the same ACL
  filter. A handful of users don't need workspace isolation on day one, and it matches the
  incremental philosophy.

Still open (both minor — neither blocks Phase 1):

- Does the browser↔local-app hop stay poll, or get a local push once the app holds a hub socket?
- Token lifetime / refresh-rotation policy.

## Appendix: second opinions

Round 1 (Codex, Gemini, Vibe) reviewed `app/sync.ts` / `db/schema.sql` / the hub compose —
**all four core calls unanimous**: API server (not raw PG), offline-first via changeset sync,
Deno/TS, incremental migration. Codex contributed the server-revision-cursor, durable-outbox +
idempotent-`mutationId`, keep-`LISTEN/NOTIFY`-behind-the-API, and the extract-a-protocol-package
boundary. All flagged `pages.content` whole-doc LWW as the real risk and "don't change the conflict
model in the same phase as the transport."

Round 2 (Codex, Vibe, GLM) weighed **build-vs-buy** explicitly: all endorsed hand-rolling over an
off-the-shelf sync engine (Electric/PowerSync/Zero/Triplit). GLM — fact-checking the 2026 landscape
(Electric now ships an *alpha* PGlite extension, so "they force you off PGlite" is no longer a clean
knockout) — contributed the unified `change_log`-trigger design, the two-authority merge rule, and
the WSS-backpressure risk, and set the "revisit Electric when selective per-page sharing gets painful
as `WHERE` filters" trigger.
