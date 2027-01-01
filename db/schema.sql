-- Shared schema. Runs on BOTH the hub's Postgres and each laptop's local PGlite,
-- so the SQL is identical everywhere (that's the whole point of PGlite over SQLite).
-- Requires Postgres 18+ (uuidv7() on the udb_* tables) = PGlite 0.5.x and the
-- postgres:18 hub image. Older tables keep gen_random_uuid() (v4) — changing a
-- default rewrites nothing and existing ids stay valid; new udb ids are time-ordered v7.

-- Every synced row carries: id (uuid), updated_at (LWW clock), origin (which node
-- wrote it), deleted (soft-delete so deletions propagate). The custom sync uses these.

-- Pages (Notion-style): one nestable tree for everything — kind: project | story | page.
-- Body = ordered block list in `content`; databases live on a page via
-- udb_databases.page_id (sidebar child) or inline as a {type:'database'} block.
create table if not exists pages (
  id uuid primary key default uuidv7(),
  parent_id uuid,                           -- null = top level; no FK: LWW pull is updated_at-ordered, so a child can arrive before its parent — readers tolerate orphans
  kind text not null default 'page',   -- project | story | page
  title text not null default '',
  icon text,
  brief text not null default '',       -- what are we trying to achieve — shown as the page description
  client_id uuid,                        -- denormalized Project page id; the tree is authoritative
  status text not null default 'open',   -- open | archived — cf. app/page-status.ts
  content jsonb not null default '[]',    -- ordered blocks (LWW whole-doc; fine single-user)
  sort_key text not null default 'a0',     -- fractional key: order among siblings
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);
create index if not exists pages_parent on pages (parent_id);

create table if not exists sessions (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  status text not null default 'active',  -- active | paused | blocked | done
  client_id uuid,                          -- denormalized Project page id; fallback when page_id is null
  repo_path text,
  branch text,
  next_step text,
  pr_url text,
  summary text not null default '',
  last_touched timestamptz not null default now(),
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);

-- Kanban statuses (the board columns). User-editable: add/rename/recolor/reorder/delete.
-- sessions.status stores the `key` (a stable slug), NOT the id, so existing rows and the
-- (repo,branch) upsert keep working. `terminal` marks done-like statuses (collapses the
-- card, ends the active-session lookup). Built-ins are seeded below with FIXED ids so every
-- node inserts the same rows and LWW sync dedupes them instead of forking four copies.
create table if not exists statuses (
  id uuid primary key default uuidv7(),
  key text not null,                    -- stable slug stored on sessions.status
  label text not null,
  color text not null,                    -- hex
  terminal boolean not null default false,   -- done-like: collapses cards, ends the active-session lookup
  sort_key text not null default 'a0',       -- fractional key: column order
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);
insert into statuses (id, key, label, color, terminal, sort_key) values
('de913146-8302-57ec-9315-72bf6939115b', 'todo', 'Todo', '#6ca9e8', false, '5'), -- statusId('todo'), so a user-made Todo column is the same row
('00000000-0000-4000-8000-000000000001', 'active', 'Active', '#7bd88f', false, 'a0'),
('00000000-0000-4000-8000-000000000002', 'paused', 'Paused', '#e3c567', false, 'a1'),
('00000000-0000-4000-8000-000000000003', 'blocked', 'Blocked', '#e06c75', false, 'a2'),
('00000000-0000-4000-8000-000000000004', 'done', 'Done', '#6b7280', true, 'a3')
on conflict (id) do nothing;

-- Status rules: guardrails on card status changes (WIP limits, no reopening). They only
-- warn. `definition` holds the rule ({count, limit} or {from, to}) so a new kind needs no migration.
create table if not exists status_rules (
  id uuid primary key default uuidv7(),
  name text not null,
  definition jsonb not null default '{}',
  sort_key text not null default 'a0',       -- fractional key: evaluation and display order
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);

-- Tags: libres, posées sur les pages. Même forme que `statuses` — vocabulaire
-- synchronisé, édité par l'utilisateur. `pages.tags` stocke la `key` (slug
-- stable) et non l'id, comme `sessions.status` : une page reste lisible même si
-- la ligne de vocabulaire n'est pas encore arrivée, elle affiche son slug.
create table if not exists tags (
  id uuid primary key default uuidv7(),
  key text not null,                    -- slug stable stocké dans pages.tags
  label text not null,
  color text not null,                    -- hex
  sort_key text not null default 'a0',
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);

-- Users: profile only — credentials come with the hub API (Phase 3) and stay hub-only,
-- so no secrets ever ride the laptop sync. Synced so every node renders authors offline.
-- The initial user is seeded with a FIXED id (same reason as the statuses seed): every
-- node inserts the identical row and LWW dedupes it instead of forking one per node.
-- Name is empty on purpose (display falls back to the node id) — set it via ⚙ Settings.
create table if not exists users (
  id uuid primary key default uuidv7(),
  name text not null default '',
  avatar text not null default '',        -- image URL or (downscaled) data URI
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);
insert into users (id) values
('00000000-0000-4000-8000-000000000101')
on conflict (id) do nothing;
-- member sees the whole workspace (the original single-user behavior); guest sees
-- only subtrees shared to them — enforced by the hub API, not the schema.
alter table users add column if not exists role text not null default 'member';

-- Per-page shares (hub-API migration, phase 7): grants a user access to a page's
-- whole subtree incl. attached databases. role: viewer (pull only) | editor (can
-- write pages/comments/db rows in the subtree). Normal synced rows — created from
-- the app UI, enforced by the hub API on /sync. Soft-deleting revokes: the API
-- sends tombstones so the guest's replica masks the subtree on next sync.
create table if not exists page_shares (
  id uuid primary key default uuidv7(),
  page_id uuid not null,   -- no FK: LWW pull order
  user_id uuid not null,   -- no FK: LWW pull order
  role text not null default 'editor',   -- viewer | editor
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);
create index if not exists page_shares_page on page_shares (page_id);
create index if not exists page_shares_user on page_shares (user_id);

-- Public share links: a capability URL for a read-only browser view of a page's
-- subtree, served by the hub's separate public listener (no account, no app).
-- Only the sha-256 of the token is stored (and synced); soft-delete revokes it.
-- Comments are never rendered on link views.
create table if not exists page_links (
  id uuid primary key default uuidv7(),
  page_id uuid not null,   -- no FK: LWW pull order
  token_hash text not null,
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);
create index if not exists page_links_page on page_links (page_id);
create index if not exists page_links_token on page_links (token_hash);
-- raw token, kept only on the creating device so the app can re-show the URL;
-- not a wire column (protocol/entities.ts) — never synced, stays null on the hub
alter table page_links add column if not exists token text;

-- Devices: NODE_ID -> user mapping ("which user am I" for a node). Rows are claimed
-- at app startup with id = uuidv5(node_id) so concurrent claims converge on one row
-- (see app/identity.ts). No unique(node_id): LWW upserts by id — deterministic ids
-- make duplicates structurally impossible.
create table if not exists devices (
  id uuid primary key default uuidv7(),
  node_id text not null,
  user_id uuid not null,   -- no FK: LWW pull order (see pages.parent_id)
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);
create index if not exists devices_node on devices (node_id);

-- Inline page comments (Notion-style, block-level). Anchored to a block by its stable
-- id inside pages.content; no FK on page_id/block_id (LWW pull is updated_at-ordered, a
-- comment can arrive before its page — readers tolerate orphans and keep `anchor` as a
-- text snapshot to still show a removed block's note). One row = one note + resolve toggle.
create table if not exists page_comments (
  id uuid primary key default uuidv7(),
  page_id uuid not null,
  block_id text not null,                    -- Block.id within pages.content
  anchor text not null default '',         -- snapshot of the block text when commented
  body text not null default '',
  author text not null default '',          -- display name of who wrote it (settings.json authorName, else node id)
  author_avatar text not null default '',        -- optional avatar of the author: image URL or (downscaled) data URI
  resolved boolean not null default false,
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);
create index if not exists page_comments_page on page_comments (page_id);
-- idempotent guard: dirs that created page_comments before these columns existed
alter table page_comments add column if not exists author text not null default '';
alter table page_comments add column if not exists author_avatar text not null default '';

-- Identity links: author/author_avatar stay as the denormalized write-time
-- snapshot; author_id/owner_id are the durable identity.
alter table page_comments add column if not exists author_id uuid;   -- no FK: LWW pull order
alter table pages add column if not exists owner_id uuid;            -- creating user; no FK

-- Optional generation stats on an agent answer (comment watcher): JSON string
-- {model, in, out, ms}. Null on human comments. Rendered as a dim footer.
alter table page_comments add column if not exists meta text;

-- Watcher status for human replies on agent threads (comment watcher). One row per
-- watched reply, written ONLY by the watcher daemon — deliberately not columns on
-- page_comments: sync is whole-row LWW, so a status write on the reply row could
-- clobber a concurrent body edit from another node. page_id is denormalized so the
-- hub ACL gates it like page_comments. body_hash pins the reply text the status
-- refers to: an edited reply re-triggers the watcher, a resolve toggle does not.
create table if not exists comment_agent_status (
  id uuid primary key default uuidv7(),
  comment_id uuid not null,             -- page_comments.id; no FK: LWW pull order
  page_id uuid not null,                -- denormalized for ACL/pruning; no FK
  status text not null default 'seen',  -- seen | answering | failed
  agent text not null default '',       -- codex | claude (who is handling it)
  body_hash text not null default '',   -- md5(reply body) when the status was set
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);
create index if not exists comment_agent_status_comment on comment_agent_status (comment_id);
create index if not exists comment_agent_status_page on comment_agent_status (page_id);

create table if not exists session_events (
  id uuid primary key default uuidv7(),
  session_id uuid not null references sessions (id),
  at timestamptz not null default now(),
  summary text,
  kind text not null default 'track',
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);
alter table session_events add column if not exists agent text;  -- claude | codex; null = human/unknown
alter table session_events add column if not exists model text;  -- exact model id that wrote the entry
alter table session_events add column if not exists tokens bigint;  -- tokens the writer reports for this entry
alter table session_events add column if not exists cost_usd double precision;  -- cost the writer reports, USD
alter table session_events add column if not exists agent_name text;  -- the writing session's own name (e.g. asso-fix-2)
alter table session_events alter column id set default uuidv7();  -- time-ordered: the tiebreak after `at`

-- Session <-> page-item links ("this session works on that TODO line"). Anchored
-- like page_comments: block_id + an `anchor` text snapshot of the item line, so
-- the link survives edits and degrades to its quote when the line disappears.
create table if not exists session_links (
  id uuid primary key default uuidv7(),
  session_id uuid not null,   -- no FK: LWW pull order
  page_id uuid not null,      -- no FK: LWW pull order
  block_id uuid,               -- list block holding the item; null = whole page
  anchor text not null default '',   -- the linked item's text at link time
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);
create index if not exists session_links_session on session_links (session_id);
create index if not exists session_links_page on session_links (page_id);
-- editor block ids are short strings (genId), not uuids
-- squawk-ignore changing-column-type -- block ids were never uuids
alter table session_links alter column block_id type text using block_id::text;
-- Pasted images; page blocks reference them as ![...](/api/assets/<id>). Metadata
-- only — bytes live on disk (ASSETS_DIR) or in S3 (TRACKER_S3_*). Not in the sync
-- table set, so references don't resolve on other nodes unless both point at S3.
create table if not exists assets (
  id uuid primary key default uuidv7(),
  mime text not null,
  store text not null default 'local',    -- local | s3
  path text not null default '',           -- filename under ASSETS_DIR, or s3 key
  created_at timestamptz not null default now(),
  deleted boolean not null default false
);
-- squawk-ignore ban-drop-column -- short-lived column, never synced
alter table assets drop column if exists data;  -- short-lived base64 variant
alter table assets add column if not exists store text not null default 'local';
alter table assets add column if not exists path text not null default '';

create table if not exists reports (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  html text not null default '',
  client_id uuid,                          -- denormalized Project page id
  created_at timestamptz not null default now(),
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);

-- User-defined databases (Notion-style). Fixed physical tables; user schemas are
-- data inside them. Derived values (formula/rollup) are computed on read, never stored.

create table if not exists udb_databases (
  id uuid primary key default uuidv7(),
  name text not null,
  icon text,
  sort_key text not null default 'a0',    -- fractional key: sidebar order
  views jsonb not null default '[]',   -- future board/chart view configs; unused in v1
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);

create table if not exists udb_properties (
  id uuid primary key default uuidv7(),
  db_id uuid not null references udb_databases (id),
  name text not null,
  type text not null,   -- title|text|number|select|multi_select|date|url|checkbox|relation|formula|rollup
  config jsonb not null default '{}',   -- per-type config (options, relation pair, formula expr, rollup agg…)
  sort_key text not null,                 -- fractional key: column order
  width int,                           -- optional column width (px)
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);
create index if not exists udb_properties_db on udb_properties (db_id);

create table if not exists udb_rows (
  id uuid primary key default uuidv7(),
  db_id uuid not null references udb_databases (id),
  icon text,                          -- emoji glyph, or an image URL / data URI
  vals jsonb not null default '{}',   -- { "<property uuid>": <typed value> } — id-keyed = rename-safe
  sort_key text not null,                 -- fractional key: row order
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);
-- idempotent guard: dirs created before the icon column existed (no migration system)
alter table udb_rows add column if not exists icon text;
create index if not exists udb_rows_db on udb_rows (db_id);

-- Relation links, stored ONLY under the owner side of a relation pair; the reverse
-- property queries with from/to swapped. No unique constraint (LWW sync upserts by
-- id, cross-node duplicates possible) — dedupe on read.
create table if not exists udb_links (
  id uuid primary key default uuidv7(),
  prop_id uuid not null references udb_properties (id),
  from_row uuid not null references udb_rows (id),
  to_row uuid not null references udb_rows (id),
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);
create index if not exists udb_links_from on udb_links (prop_id, from_row);
create index if not exists udb_links_to on udb_links (prop_id, to_row);

-- Coding-agent linkage. claude_id stores either a Claude or Codex transcript UUID
-- (the name predates Codex support); agent identifies the provider.
alter table sessions add column if not exists claude_id uuid;
alter table sessions add column if not exists agent text;
alter table sessions add column if not exists page_id uuid references pages (id);
alter table sessions add column if not exists specs_page_id uuid references pages (id);
-- specs are a page (protocol 4); the text column that preceded it is gone.
-- squawk-ignore ban-drop-column -- specs moved to a page (protocol 4)
alter table sessions drop column if exists specs;
alter table reports add column if not exists page_id uuid references pages (id);
alter table udb_databases add column if not exists page_id uuid references pages (id);

-- Projects and stories are pages: client_id survives only as a denormalized
-- pointer, with no table behind it.
alter table pages add column if not exists color text;
-- jsonb et pas text[] : rien dans ce schéma n'utilise de tableau natif, alors
-- que `content` et `views` sont déjà en jsonb.
alter table pages add column if not exists tags jsonb not null default '[]';
alter table sessions add column if not exists tags jsonb not null default '[]';
-- every branch the card has shipped, newline-separated; `branch` is the latest
alter table sessions add column if not exists branches text default '';
update sessions set branches = branch
where coalesce(branches, '') = '' and coalesce(branch, '') <> '';
alter table sessions add column if not exists done_at timestamptz;

-- A project's repos, recognised by git remote (paths differ per machine)
create table if not exists project_repos (
  id uuid primary key default uuidv7(),
  project_id uuid not null,               -- the project page; no FK (LWW pull order)
  name text not null default '',
  remote text not null default '',        -- normalised: host/owner/repo, lowercase
  sort_key text not null default 'a0',
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);
create index if not exists project_repos_remote on project_repos (remote) where not deleted;
-- Each user's agent per project (New terminal preselects it); id derived from (user, project)
create table if not exists user_project_agents (
  id uuid primary key,                    -- md5(user_id || project_id)::uuid: one row per pair on every node
  user_id uuid not null,
  project_id uuid not null,               -- the project page; no FK (LWW pull order)
  provider text not null default '',      -- claude | codex | shell | ...
  account text not null default '',       -- Claude account name; '' = the default account
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);
alter table sessions add column if not exists repo_id uuid;
-- Interactive HTML apps agents publish: every version kept, state saved per key
create table if not exists artifacts (
  id uuid primary key default uuidv7(),
  title text not null default '',
  client_id uuid,                         -- the project page; no FK (LWW pull order)
  session_id uuid,                        -- the card that published it
  created_at timestamptz not null default now(),
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);
create table if not exists artifact_versions (
  id uuid primary key default uuidv7(),
  artifact_id uuid not null,
  version int not null,
  html text not null default '',
  note text not null default '',
  created_at timestamptz not null default now(),
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);
create index if not exists artifact_versions_artifact on artifact_versions (artifact_id, version);
create table if not exists artifact_state (
  id uuid primary key,                    -- uuid v5 of (artifact_id, key)
  artifact_id uuid not null,
  key text not null,
  value text,                             -- JSON text; jsonb would sync a bare string as invalid JSON
  origin text not null default 'seed',
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);
create index if not exists artifact_state_artifact on artifact_state (artifact_id) where not deleted;

-- this machine's checkout of each repo (NOT synced)
create table if not exists repo_checkouts (
  repo_id uuid primary key,
  path text not null
);
-- this machine's agent bots: what Slack, hooks and the app start runs from (NOT synced: paths and hook secrets are per machine)
create table if not exists agent_bots (
  id uuid primary key default uuidv7(),
  name text not null unique,              -- how Slack addresses it: [a-z0-9-], up to 32
  provider text not null default 'claude',
  cwd text not null,                      -- '' = runs use its own workspace
  mode text,
  model text,
  effort text,
  slack boolean not null default false,
  hook text not null,                     -- the secret a hook starts its runs with
  created_at timestamptz not null default now()
);
alter table agent_bots add column if not exists role text;   -- one line, up to 120 characters
alter table agent_bots add column if not exists face text;   -- style f, s, c or b + 1..4; null = f1
alter table agent_bots add column if not exists hue integer; -- 0-359; null = derived from the name
alter table agent_bots add column if not exists sandbox boolean not null default false; -- runs start sandboxed or not at all
alter table agent_bots add column if not exists project_id uuid; -- a project page; no FK, pages sync and may vanish
alter table agent_bots add column if not exists instructions text; -- system prompt appended at run start, up to 32 KiB
alter table agent_bots add column if not exists agent_defaults jsonb; -- {agent: {model, effort}} for the agents other than `provider`, whose own are `model` and `effort`
-- the models each agent last advertised on this machine (NOT synced): what the bot form offers
create table if not exists agent_models (
  provider text primary key,
  models jsonb not null,                  -- [{value, label, description, efforts}], as a run reports them
  seen_at timestamptz not null default now()
);
-- a bot's uploaded avatar (NOT synced)
create table if not exists agent_bot_images (
  bot_id uuid primary key references agent_bots (id) on delete cascade,
  content_type text not null,             -- image/png | image/jpeg | image/webp, from the bytes
  bytes bytea not null                    -- up to 256 KiB
);
-- the runs this machine's bots started, kept after the runs close (NOT synced)
create table if not exists agent_bot_runs (
  run_id text primary key,
  bot_id uuid not null references agent_bots (id) on delete cascade,
  source text not null,                   -- slack | hook | app | relay | schedule
  requester text not null,
  summary text not null,                  -- the task's first 200 characters
  started_at timestamptz not null default now(),
  ended_at timestamptz,                   -- when the first turn ended; null while running or unknown
  outcome text                            -- success | error | interrupted, of the first turn
);
create index if not exists agent_bot_runs_bot on agent_bot_runs (bot_id, started_at);
alter table agent_bot_runs add column if not exists cwd text;      -- the folder the run worked in
alter table agent_bot_runs add column if not exists provider text; -- claude | codex; null = before it was kept
-- local cron schedules for bots (NOT synced)
create table if not exists agent_bot_schedules (
  id uuid primary key default uuidv7(),
  bot_id uuid not null references agent_bots (id) on delete cascade,
  name text not null,
  cron text not null,                     -- 5-field cron (min hour dom month dow) or @hourly/@daily/@weekly
  prompt text not null,
  enabled boolean not null default true,
  last_run_at timestamptz,
  last_run_id text,
  last_error text,
  created_at timestamptz not null default now(),
  unique (bot_id, name)
);
-- Local projections keep shared timers invisible to legacy schedulers.
alter table agent_bot_schedules add column if not exists shared_enabled boolean;
alter table agent_bot_schedules add column if not exists resume_at timestamptz;
create table if not exists agent_shared_bots (
  bot_id uuid primary key references agent_bots (id) on delete cascade,
  binding text not null,
  device text not null,
  source_device text not null,
  revision bigint not null,
  definition jsonb not null,
  routing jsonb not null,
  enabled boolean not null default false
);

create table if not exists agent_shared_starts (
  bot_id uuid not null references agent_bots (id) on delete cascade,
  schedule_id uuid not null,
  at bigint not null,
  run_id text,
  primary key (schedule_id, at)
);
create index if not exists agent_shared_starts_run on agent_shared_starts (bot_id, run_id);

create table if not exists agent_shared_run_sync (
  bot_id uuid not null references agent_bots (id) on delete cascade,
  device text not null,
  run_id text not null references agent_bot_runs (run_id) on delete cascade,
  wire jsonb not null,
  binding text not null,
  primary key (bot_id, binding, device, run_id)
);

-- local and hub-relayed webhooks for bots (NOT synced; signing secrets live in secrets.json)
create table if not exists agent_bot_webhooks (
  id uuid primary key default uuidv7(),
  bot_id uuid not null references agent_bots (id) on delete cascade,
  name text not null,
  provider text not null,                 -- github | gitlab | generic
  events jsonb not null default '[]'::jsonb,
  author_filter text not null default '',
  branch_filter text not null default '',
  failing_only boolean not null default false,
  prompt_prefix text not null default '',
  enabled boolean not null default true,
  hub_relay_id text,
  hub_url text,
  last_event_at timestamptz,
  last_status text,
  last_error text,
  created_at timestamptz not null default now(),
  unique (bot_id, name)
);
-- its path on this machine's Tailscale Funnel; null = not public that way
alter table agent_bot_webhooks add column if not exists funnel_token text;
-- local log of recent incoming webhook deliveries (NOT synced; capped per webhook)
create table if not exists agent_bot_webhook_deliveries (
  id uuid primary key default uuidv7(),
  webhook_id uuid not null references agent_bot_webhooks (id) on delete cascade,
  via text not null,                      -- local | hub | funnel
  event text not null default '',
  delivery_id text,
  status text not null,                   -- started | ignored | pong | rejected | duplicate | disabled | error
  reason text,
  run_id text,
  received_at timestamptz not null default now()
);
create index if not exists agent_bot_webhook_deliveries_wh
on agent_bot_webhook_deliveries (webhook_id, received_at desc);
-- what reached a bot and what it did with it (NOT synced; capped per bot)
create table if not exists agent_bot_events (
  id uuid primary key default uuidv7(),
  bot_id uuid not null references agent_bots (id) on delete cascade,
  source text not null,                   -- slack | webhook | hook | schedule | app
  provider text,                          -- a webhook's: github | gitlab | generic
  origin text not null default '',        -- where it came from: a channel, a webhook, a schedule
  sender text not null default '',        -- who or what sent it
  said text not null default '',          -- what it said, its first 200 characters
  decision text not null,                 -- started | ignored | rejected | duplicate | skipped
  reason text,                            -- why it started nothing
  warning text,                           -- what its run got less of
  run_id text,                            -- the run it started
  received_at timestamptz not null default now()
);
create index if not exists agent_bot_events_bot on agent_bot_events (bot_id, received_at desc);
-- this machine's agent-view runs, listed stopped after a restart (NOT synced)
create table if not exists agent_runs (
  id text primary key,
  record jsonb not null                   -- folder, conversation, mode, hook secret, bot
);
-- Slack events this machine already acted on, so a redelivery never starts a second run (NOT synced)
create table if not exists slack_events (
  event_id text primary key,
  event_time bigint not null              -- Slack's event_time, seconds; rows past a day are dropped
);
-- a bot's own Slack app, its tokens and who may ask it (NOT synced: the tokens stay on this machine)
create table if not exists agent_bot_slack (
  bot_id uuid primary key references agent_bots (id) on delete cascade,
  team_id text not null,
  team_name text not null,
  app_id text,                            -- from the app token; null when it does not say
  bot_user_id text not null,              -- the @name people mention
  bot_user_name text not null,            -- its user name, as Slack shows it
  bot_id_slack text not null,
  app_token text not null,                -- xapp-, Socket Mode
  bot_token text not null,                -- xoxb-, posts as the bot
  allowed jsonb not null default '[]',    -- Slack user ids who may ask
  anyone boolean not null default false,  -- anyone in the workspace but bots may ask
  created_at timestamptz not null default now()
);

-- A Slack workspace's app configuration token: lets Trame create each bot's app (local, not synced)
create table if not exists agent_slack_config (
  team_id text primary key,
  user_id text not null,                  -- who generated it; apps it creates are theirs
  refresh_token text not null,            -- xoxe-, single use: replaced by every rotation
  access_token text not null,             -- xoxe.xoxp-, lasts 12 h
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

-- The Slack app Trame created for a bot, before and after it is connected (local, not synced)
create table if not exists agent_bot_slack_app (
  bot_id uuid primary key references agent_bots (id) on delete cascade,
  team_id text not null,
  app_id text not null,
  created_at timestamptz not null default now()
);

-- a sandboxed bot's tools (NOT synced); their tokens are in the secrets file
create table if not exists agent_bot_tools (
  bot_id uuid not null references agent_bots (id) on delete cascade,
  name text not null,
  hosts jsonb not null default '[]',      -- where the token may be sent
  env jsonb not null default '[]',        -- variables holding the placeholder
  vars jsonb not null default '{}',       -- plain variables
  program text,                           -- a program of this machine the sandbox may run
  created_at timestamptz not null default now(),
  primary key (bot_id, name)
);

create or replace function trame_session_done_at() returns trigger
language plpgsql as $fn$
begin
  -- a value the writer set itself (a synced row) stands
  if tg_op = 'UPDATE' and new.done_at is distinct from old.done_at then
    return new;
  end if;
  if not exists (select 1 from statuses where key = new.status and terminal and not deleted) then
    new.done_at := null;
  elsif new.done_at is null then
    new.done_at := clock_timestamp();
  end if;
  return new;
end;
$fn$;

create or replace trigger sessions_done_at before insert or update on sessions
for each row execute function trame_session_done_at();
-- cards done before the column existed: their last activity is the closest known date
update sessions set done_at = last_touched
where done_at is null and status in (
  select key from statuses
  where terminal and not deleted
);
-- « story » désignait à la fois cette colonne et kind='story' — l'énoncé du but, c'est le brief.
do $$ begin
  if exists (select 1 from information_schema.columns
             where table_name = 'pages' and column_name = 'story') then
    alter table pages rename column story to brief;
  end if;
end $$;
-- squawk-ignore ban-drop-constraint -- legacy client_id, replicas already migrated
alter table pages drop constraint if exists pages_client_id_fkey;
-- squawk-ignore ban-drop-constraint -- legacy client_id, replicas already migrated
alter table sessions drop constraint if exists sessions_client_id_fkey;
-- squawk-ignore ban-drop-constraint -- legacy client_id, replicas already migrated
alter table reports drop constraint if exists reports_client_id_fkey;

-- Local-only sync bookkeeping (harmless if it also exists on the hub).
create table if not exists sync_state (
  id int primary key default 1,
  last_pulled_at timestamptz not null default 'epoch',
  last_pushed_at timestamptz not null default 'epoch'
);
insert into sync_state (id) values (1) on conflict do nothing;
-- Hub-API sync cursor (phase 3): last change_log rev consumed. Null = never synced
-- through the API → next pass does a full snapshot. Independent of the timestamp
-- watermarks so either transport can take over without a re-pull storm.
alter table sync_state add column if not exists api_cursor bigint;

-- Change log. Per-replica, NOT synced. One mechanism, three jobs: rev is the pull
-- cursor (server-issued, monotonic — client clocks never order delivery), the triggers
-- capture every write in the same transaction (locally: the durable outbox source),
-- and NOTIFY 'changes' is the WS-nudge fan-out signal.
create table if not exists change_log (
  rev bigint generated always as identity primary key,
  entity text not null,               -- table name
  row_id uuid not null,
  op text not null,                   -- upsert | delete (soft-deletes log as delete)
  at timestamptz not null default now(),
  actor uuid,                         -- users.id; null unless the API set trame.actor
  source text                         -- 'api' on a hub write; null on a local PGlite write
);

create or replace function trame_log_change() returns trigger
language plpgsql as $fn$
begin
  insert into change_log (entity, row_id, op, actor, source)
  values (
    tg_table_name,
    case when tg_op = 'DELETE' then old.id else new.id end,
    case
      when tg_op = 'DELETE' then 'delete'
      when new.deleted then 'delete'
      else 'upsert'
    end,
    nullif(current_setting('trame.actor', true), '')::uuid,
    nullif(current_setting('trame.source', true), '')
  );
  perform pg_notify('changes', '');
  return null;
end;
$fn$;

do $$
declare t text;
begin
  foreach t in array array['users','devices','pages','page_shares','page_links','page_comments','comment_agent_status','statuses','status_rules','tags','sessions',
                           'session_events','reports','udb_databases','udb_properties','udb_rows','udb_links','project_repos',
                           'artifacts','artifact_versions','artifact_state','user_project_agents'] loop
    execute format(
      'create or replace trigger %I after insert or update or delete on %I for each row execute function trame_log_change()',
      t || '_change_log', t
    );
  end loop;
end $$;

-- Compaction: this file re-runs on every local start and every hub deploy, so this
-- IS the scheduled cleanup. Safe: poll + cursor self-heal; a device offline >30 days
-- re-syncs from scratch.
delete from change_log
where at < now() - interval '30 days';

-- Catalog documentation (COMMENT ON is idempotent — safe to re-run every startup).
-- Shows up in \d+ / \dt+ so the schema is self-describing from psql on the hub too.

comment on table pages is 'Notion-style page tree: one nestable hierarchy for everything. kind: project | story | page.';
comment on column pages.parent_id is 'Parent page; null = top level. Deliberately NO FK: LWW pull is updated_at-ordered so a child can arrive before its parent — readers tolerate orphans.';
comment on column pages.kind is 'project | story | page. Behavioral: a plain page becomes a story (one-way) when a session attaches. Stories carry story/status and are what sessions ladder up to.';
comment on column pages.icon is 'Emoji glyph, or an image URL / data URI.';
comment on column pages.brief is 'What are we trying to achieve — shown as the page description.';
comment on column pages.status is 'open | archived — the page axis: is this THING still worth seeing. Distinct from sessions.status (the board columns), which says what is happening to the WORK; a story carries several sessions and cannot have one of those. Read for every kind (fold archived, filter the pickers); only kind=''story'' has an editor for it today.';
comment on column pages.content is 'Ordered block list (jsonb). Whole-doc LWW — concurrent offline edits collide; acceptable single-user.';
comment on column pages.sort_key is 'Fractional order key among siblings (base-36 midpoint string; sorts identically in SQL and JS).';
comment on column pages.owner_id is 'users.id of the creator (no FK: LWW pull order). Ownership semantics only — ACL enforcement is a later phase.';

comment on table page_comments is 'Inline block-level page comments (Notion-style). Anchored by block_id to a block in pages.content; one row = one note + resolve toggle. No FK (LWW pull ordering); anchor keeps the block''s text so a removed block''s note still renders.';
comment on column page_comments.author_id is 'users.id of the writer (no FK: LWW pull order). author/author_avatar stay as the write-time display snapshot.';

comment on table users is 'User profiles (identity for authors/owners). Profile only — credentials are hub-side (phase 3), never synced. The initial user is seeded with a fixed id so LWW dedupes across nodes.';
comment on column users.role is 'member (whole workspace, the original behavior) | guest (only shared subtrees). Enforced by the hub API on /sync.';

comment on table page_shares is 'Per-page access grants (phase 7): user × page × role, covering the page''s subtree + attached databases. viewer = read; editor = also write. Enforced by the hub API; soft-delete revokes via tombstones on the guest''s next pull.';
comment on column page_shares.role is 'viewer | editor.';

comment on table page_links is 'Public share links: capability URLs for a read-only browser view of a page''s subtree, served by the hub''s public listener. Stores only the sha-256 of the token; soft-delete revokes.';
comment on column users.name is 'Display name shown on comments; empty = fall back to the device''s node id.';
comment on column users.avatar is 'Image URL or (downscaled) data URI.';

comment on table devices is 'NODE_ID -> user mapping. Claimed at app startup with id = uuidv5(node_id) so concurrent claims converge; unclaimed nodes wait for the hub-API claim flow (phase 3).';
comment on column devices.node_id is 'The device''s NODE_ID (TRACKER_NODE_ID env, else hostname) — same value rows carry as origin.';
comment on column devices.user_id is 'users.id this device writes as (no FK: LWW pull order).';

comment on table sessions is 'Coding-agent work sessions — the kanban cards. Upserted by the Trame tracking skill via transcript id or repo_path+branch.';
comment on column sessions.status is 'active | paused | blocked | done — the board columns.';
comment on column sessions.page_id is 'The anchor: the page this session ladders up to. Attaching promotes a plain page to kind=''story''. Story/project are derived by walking the tree up from it.';
comment on column sessions.next_step is 'One imperative line — what to do next.';
comment on column sessions.specs_page_id is 'The session''s spec page: either a lazily created subpage of the story (deterministic id) or an existing page adopted as the card''s specs.';
comment on column sessions.claude_id is 'Claude Code or Codex transcript UUID (the name predates Codex). Imported cards also carry it as their id.';
comment on column sessions.agent is 'Transcript provider: claude or codex. Null on manual cards.';
comment on column sessions.summary is 'Last "what happened" blurb; a changed value is also appended to session_events as the worklog.';
comment on column sessions.last_touched is 'Activity clock for board ordering (distinct from updated_at, the LWW clock).';
comment on table project_repos is 'Repos of a project page, matched to folders by normalised git remote; each machine keeps its checkout path in repo_checkouts.';
comment on column sessions.repo_id is 'project_repos row the card works in; set when filed, null on older cards (resolved from repo_path on read).';
comment on column sessions.done_at is 'When the card entered a terminal status; null while open. Kept by the sessions_done_at trigger.';

comment on table statuses is 'Kanban board columns — user-editable. sessions.status stores statuses.key (a stable slug), not the id. terminal marks done-like columns. Built-ins (active/paused/blocked/done) are seeded with fixed ids so LWW sync dedupes them.';
comment on table status_rules is 'Guardrails on card status changes, checked by the local app routes (status move, track, page to card, restore). Warn only: a broken rule adds a line to the response note. definition: {count, limit} (a board query and a maximum) or {from, to} (status keys, *, terminal, open).';
comment on column statuses.key is 'Stable slug written to sessions.status; immutable after creation so existing sessions never orphan.';
comment on column statuses.terminal is 'Done-like: collapses the card and excludes the session from the (repo,branch) active-session lookup.';

comment on table session_events is 'Append-only worklog per session (kind: track | log | status …).';
comment on column session_events.at is 'Event time (updated_at is the sync clock, not the event time).';
comment on column session_events.kind is 'track (from /project:track) | log (manual) | status changes.';

comment on table reports is 'Claude-published HTML reports, browsable in Explore. html is the full self-contained document.';
comment on column reports.page_id is 'Page this report belongs to.';

comment on table artifacts is 'Interactive HTML apps agents publish, served on an opaque origin at /artifact/<id>. The current version is the highest in artifact_versions.';
comment on table artifact_versions is 'Every published version of an artifact (512 KB of HTML at most). Restoring one publishes it again, so versions only grow. Two machines publishing offline can share a number; readers order by version, then created_at.';
comment on table artifact_state is 'What an artifact saved through trame.storage: one JSON text value per key (64 KB), 1 MB per artifact. The id is derived from (artifact_id, key) so every machine writes the same row.';

comment on table udb_databases is 'User-defined databases (Notion-style): the definition row. User schemas are DATA in udb_* — fixed physical tables so the sync TABLES list never changes.';
comment on column udb_databases.icon is 'Emoji glyph, or an image URL / data URI (sidebar + header).';
comment on column udb_databases.page_id is 'Page this database lives under (sidebar child of that page).';
comment on column udb_databases.views is 'Future board/chart view configs (jsonb array); unused in v1, reserved to dodge the no-migration problem.';

comment on table udb_properties is 'Typed columns of a user database. type: title|text|number|select|multi_select|date|url|checkbox|relation|formula|rollup.';
comment on column udb_properties.config is 'Per-type config (jsonb): select options {id,name,color}; relation {target_db,pair,owner}; formula {expr — raw SQL over sibling columns}; rollup {relation_prop,target_prop,agg,date_prop}; number {format,precision}; date {end}.';
comment on column udb_properties.sort_key is 'Fractional column-order key (base-36 midpoint string).';
comment on column udb_properties.width is 'Column width in px (drag-resized); null = per-type default.';

comment on table udb_rows is 'Rows of user databases. Values live in one jsonb keyed by PROPERTY ID (rename-safe). Derived values (formula/rollup) are computed on read, never stored.';
comment on column udb_rows.icon is 'Emoji glyph, or an image URL / data URI.';
comment on column udb_rows.vals is '{ "<property uuid>": value } — number: number; select: option id; multi_select: option-id array; date: {start,end?}; checkbox: bool; text/url/title: string. Readable join: jsonb_object_agg(p.name, r.vals->p.id::text).';
comment on column udb_rows.sort_key is 'Fractional row-order key (base-36 midpoint string).';

comment on table udb_links is 'Relation instances (m2m). Stored ONLY under the owner side''s property; the reverse property queries with from/to swapped. No unique constraint (LWW upserts by id) — readers dedupe.';
comment on column udb_links.prop_id is 'The OWNER-side relation property (config.owner = true).';
comment on column udb_links.from_row is 'Row in the owner property''s database.';
comment on column udb_links.to_row is 'Row in the target database.';

comment on table change_log is 'Per-replica write log (NOT synced), trigger-fed in the mutation''s own txn. rev = the server pull cursor; local side is the durable outbox source. Compacted to 30 days on every schema run.';
comment on column change_log.rev is 'Monotonic, replica-issued. The ordering authority for the future changeset /sync — never a client clock.';
comment on column change_log.op is 'upsert | delete. Soft-deletes (deleted=true) log as delete; readers of the log never need the LWW envelope.';
comment on column change_log.actor is 'users.id of the writer; null until the API stamps trame.actor (phase 3+).';
comment on column change_log.source is 'Write channel: ''api'' on a hub write, null on a local PGlite write.';

comment on table sync_state is 'Local-only LWW watermarks (singleton id=1). Stores the max updated_at actually seen, not now() — robust to clock skew.';
comment on column sync_state.last_pulled_at is 'Remote-clock watermark: pull fetches remote rows newer than this.';
comment on column sync_state.last_pushed_at is 'Local-clock watermark: push sends own-origin rows newer than this.';

-- The LWW quartet is on every synced table — document once, apply everywhere.
do $$
declare t text;
begin
  foreach t in array array['pages','page_comments','comment_agent_status','statuses','status_rules','sessions','session_events','reports',
                           'udb_databases','udb_properties','udb_rows','udb_links','users','devices','page_shares','page_links','project_repos',
                           'artifacts','artifact_versions','artifact_state','user_project_agents'] loop
    execute format('comment on column %I.id is %L', t, 'PK. uuidv7() on newer tables (time-ordered), gen_random_uuid() v4 on the originals — minted per node, no sequence (offline multi-writer).');
    execute format('comment on column %I.origin is %L', t, 'NODE_ID that wrote the row — push only sends own-origin rows (not ones just pulled).');
    execute format('comment on column %I.updated_at is %L', t, 'LWW clock: on conflict the newer updated_at wins, on both ends of the sync.');
    execute format('comment on column %I.deleted is %L', t, 'Soft delete so deletions propagate through sync; readers filter "not deleted".');
  end loop;
end $$;
