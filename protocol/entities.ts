// The synced entities and their wire columns — the single source of truth shared by
// the desktop backend and the hub (crates/trame-hub, through rust-entities.json). Order matters: referenced
// tables come before their referrers (no FKs, but pulls apply in this order).
// v3: dropped the frozen `clients` entity and the `objective_id` columns.
// v4: sessions specs text column replaced by specs_page_id (specs are pages).
// v5: tags entity + pages.tags (the keys a page carries); pages.story renamed to brief.
// v6: session-owned tags, independent of story and specs-page tags.
// v7: sessions.branches (a card holds every branch it shipped).
// v8: session_events.model / tokens / cost_usd / agent_name (who wrote a worklog entry, at what cost).
// v9: sessions.done_at (when a card entered a terminal status).
// v10: project_repos entity + sessions.repo_id (a project's repos, matched by git remote).
// v11: artifacts, artifact_versions and artifact_state entities (HTML apps agents publish).
// v12: status_rules entity (WIP limits and transition rules on card status changes).
// v13: user_project_agents entity (each user's agent per project, for New terminal).
export const PROTOCOL_VERSION = 13;

export const ENTITIES = [
  {
    name: "users",
    cols: ["id", "name", "avatar", "role", "origin", "updated_at", "deleted"],
  },
  {
    name: "devices",
    cols: ["id", "node_id", "user_id", "origin", "updated_at", "deleted"],
  },
  {
    name: "tags",
    cols: [
      "id",
      "key",
      "label",
      "color",
      "sort_key",
      "origin",
      "updated_at",
      "deleted",
    ],
  },
  {
    name: "pages",
    cols: [
      "id",
      "parent_id",
      "kind",
      "title",
      "icon",
      "brief",
      "client_id",
      "status",
      "content",
      "color",
      "tags",
      "sort_key",
      "owner_id",
      "origin",
      "updated_at",
      "deleted",
    ],
  },
  {
    name: "project_repos",
    cols: ["id", "project_id", "name", "remote", "sort_key", "origin", "updated_at", "deleted"],
  },
  {
    name: "user_project_agents",
    cols: ["id", "user_id", "project_id", "provider", "account", "origin", "updated_at", "deleted"],
  },
  {
    name: "page_shares",
    cols: [
      "id",
      "page_id",
      "user_id",
      "role",
      "origin",
      "updated_at",
      "deleted",
    ],
  },
  {
    name: "page_links",
    cols: ["id", "page_id", "token_hash", "origin", "updated_at", "deleted"],
  },
  {
    name: "page_comments",
    cols: [
      "id",
      "page_id",
      "block_id",
      "anchor",
      "body",
      "author",
      "author_avatar",
      "author_id",
      "resolved",
      "meta",
      "origin",
      "updated_at",
      "deleted",
    ],
  },
  {
    name: "comment_agent_status",
    cols: [
      "id",
      "comment_id",
      "page_id",
      "status",
      "agent",
      "body_hash",
      "origin",
      "updated_at",
      "deleted",
    ],
  },
  {
    name: "statuses",
    cols: [
      "id",
      "key",
      "label",
      "color",
      "terminal",
      "sort_key",
      "origin",
      "updated_at",
      "deleted",
    ],
  },
  {
    name: "status_rules",
    cols: ["id", "name", "definition", "sort_key", "origin", "updated_at", "deleted"],
  },
  {
    name: "sessions",
    cols: [
      "id",
      "title",
      "status",
      "client_id",
      "page_id",
      "repo_path",
      "branch",
      "branches",
      "next_step",
      "specs_page_id",
      "tags",
      "pr_url",
      "summary",
      "claude_id",
      "agent",
      "last_touched",
      "done_at",
      "repo_id",
      "origin",
      "updated_at",
      "deleted",
    ],
  },
  {
    name: "session_links",
    cols: [
      "id",
      "session_id",
      "page_id",
      "block_id",
      "anchor",
      "origin",
      "updated_at",
      "deleted",
    ],
  },
  {
    name: "session_events",
    cols: [
      "id",
      "session_id",
      "at",
      "summary",
      "agent",
      "model",
      "tokens",
      "cost_usd",
      "agent_name",
      "kind",
      "origin",
      "updated_at",
      "deleted",
    ],
  },
  {
    name: "reports",
    cols: [
      "id",
      "title",
      "html",
      "client_id",
      "page_id",
      "created_at",
      "origin",
      "updated_at",
      "deleted",
    ],
  },
  {
    name: "artifacts",
    cols: ["id", "title", "client_id", "session_id", "created_at", "origin", "updated_at", "deleted"],
  },
  {
    name: "artifact_versions",
    cols: ["id", "artifact_id", "version", "html", "note", "created_at", "origin", "updated_at", "deleted"],
  },
  {
    name: "artifact_state",
    cols: ["id", "artifact_id", "key", "value", "origin", "updated_at", "deleted"],
  },
  {
    name: "udb_databases",
    cols: [
      "id",
      "name",
      "icon",
      "page_id",
      "sort_key",
      "views",
      "origin",
      "updated_at",
      "deleted",
    ],
  },
  {
    name: "udb_properties",
    cols: [
      "id",
      "db_id",
      "name",
      "type",
      "config",
      "sort_key",
      "width",
      "origin",
      "updated_at",
      "deleted",
    ],
  },
  {
    name: "udb_rows",
    cols: [
      "id",
      "db_id",
      "icon",
      "vals",
      "sort_key",
      "origin",
      "updated_at",
      "deleted",
    ],
  },
  {
    name: "udb_links",
    cols: [
      "id",
      "prop_id",
      "from_row",
      "to_row",
      "origin",
      "updated_at",
      "deleted",
    ],
  },
] as const;

export type EntityName = (typeof ENTITIES)[number]["name"];

export const entityByName = new Map(ENTITIES.map((e) => [e.name as string, e]));
