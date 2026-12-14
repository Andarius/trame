# Hub API parity

The Rust hub (`crates/trame-hub`) replaced the Bun one, which was deleted from this repository after the production cut-over. This harness compares the two: the Bun baseline runs from a checkout of a release that still has `hub/api` (v0.43.0 or earlier).

Run from the repository root with Python 3.12, OpenSSL, Bun 1.4.5, Node.js, and PostgreSQL 18 binaries.

```sh
git worktree add .scratch/bun-hub v0.43.0
(cd .scratch/bun-hub/hub/api && bun install --frozen-lockfile)
(cd .scratch/bun-hub && npm ci --prefix app/web && npm run build:link --prefix app/web && bun scripts/gen-link-embed.ts)
just link-build
cargo build --locked -p trame-hub
TRAME_PG_BIN=/path/to/postgresql/18/bin python3 hub/parity.py \
  --baseline "bun --no-env-file .scratch/bun-hub/hub/api/main.ts"
```

`just link-build` builds the link viewer into `app/web/dist-link`. The Rust hub serves that directory (`TRACKER_LINK_WEB_DIR`). The Bun baseline embeds its own build in `hub/api/link-embed.ts`, generated in its checkout.

The harness launches a temporary PostgreSQL cluster with two independently seeded databases. It mints tokens with each hub's CLI and invites a guest with it. It sends HTTPS requests to the API listener using a disposable pinned CA, and plain HTTP requests to the public link listener. It compares responses, persisted rows, and ordered `change_log` entries after each request. Generated UUIDs are matched by their first logged write. Timestamps generated during the run are normalized. Per-run secrets are masked: link tokens, expiry times, comment-link ids, and visitor tags. Any unexplained mismatch exits with status `1`.

It covers these routes:

- `/health` and the `/api` contract: auth, protocol, guest refusal, writes with their actor and source, and rollback on error.
- `POST /sync`: validation errors, member and guest snapshots, LWW push, a page of the log, soft deletes, and guest write refusal.
- `GET` and `PUT /usage`: access, validation, replace-and-sum storage, and reads across a user's devices.
- Comment links: mint and revoke under `/api`, and the public `/l/c/*` preflight, gate, post, threads, and resolve.
- Page links: `/l/<token>`, out-of-scope pages, unknown tokens, and viewer assets.
- `GET /ws`: refusal without an upgrade or with a bad token, hello catch-up, ping, and the debounced nudge after a write.

The rollback case sends invalid page content for a repo with no project. It expects HTTP `400`, one allocated change revision, and zero committed changes to rows or `change_log`. PostgreSQL's identity sequence keeps its allocation after rollback, which proves the request attempted a write.

## Known differences

The harness prints these as `KNOWN` and still passes. Each is a Bun defect that the Rust hub does not copy.

- **Malformed JSON text.** A truncated page body returns `400` on both hubs. The message comes from Bun's JSON parser on one side and from the Rust hub's V8-style wording on the other.
- **A failing mutation in `/sync`.** Bun answers `500` for the whole batch. Its raw `savepoint` statements don't survive a failed query under postgres.js, so one bad row stalls a device's queue. Rust rejects that mutation alone and acknowledges the rest, as the protocol states.
- **A deleted user's device on `/sync`.** Bun's ACL treats a missing or deleted user as a member and serves the whole workspace. Rust gives it a guest's empty grants: user profiles and its own devices.

These hardening changes are intentional, because the Rust hub fronts production with guests. Bun has each defect. Rust tests in `crates/trame-hub` cover them instead of the harness:

- **Guest self-promotion.** A guest may edit its own `users` row, but never its `role` or `deleted` flag. Test: `guests_cannot_escalate_take_over_or_hijack`.
- **Takeover by id.** A guest write is checked against the stored row as well as the incoming one. The guest needs edit rights on the stored row, and on any new parent: `pages.parent_id`, `udb_databases.page_id`, `udb_rows.db_id`, `udb_properties.db_id`, `page_comments.page_id`, and so on. `owner_id` may change only when the stored owner is the caller, and a comment's `author_id` never changes. A pushed `updated_at` is capped at the hub clock plus 5 minutes for every caller, so a future stamp can't pin a row. Test: the same one.
- **Deletes.** They are authorized against the stored row named by the mutation id, not against the sent value. Test: the same one.
- **Device hijack.** A guest may write only the `devices` row of its own node, bound to itself. The token lookup now picks a node's binding deterministically (`order by id`). No unique index on `devices.node_id` was added: `db/schema.sql` documents duplicates as possible by design, and an index would fail on existing duplicate rows without a data migration. Test: the same one.
- **Skipped revisions on pull.** `rev` is allocated before commit, so a pull could see rev 101 before rev 100 committed and move past it. Every hub write that logs changes now takes one transaction-level advisory lock first (`sync::WRITE_LOCK`). Writers serialize, so revs commit in order; this is the simplest correct fix with no schema change. Writes made with `psql` directly bypass it. Test: `hub_writers_commit_in_rev_order`.
- **Public link databases.** The page link viewer ships only databases attached to a page inside the linked tree. Before, a database block could name any `db_id`. Test: `link_viewer_ships_a_scoped_sanitized_payload`.
- **Public error detail.** A `500` on `/l/c/*` or `/ws` answers `internal error`, and the database text goes only to the log.
- **Public body size.** `/l/c/*` bodies are capped at 64 KiB, and `/api` bodies at 128 MiB. Test: `writes_are_capped_per_link_whatever_the_caller_claims`.

These differences are outside the harness:

- **`bigint` columns** such as `session_events.tokens` arrive as JSON numbers from Rust and as strings from Bun. Clients apply both.
- **Children order** in a page link payload sorts by `sort_key` byte order. Bun used `localeCompare`, which mis-orders mixed-case fractional keys.
- **The write limit** on public comments is per process in both hubs. A restart resets it.

## Cut-over

1. Run `just db-deploy` from a checkout with this change. `deploy.sh` builds and copies the link bundle to `~/Apps/trame/link-web`, removes the `trame-api` container to free `:8443` and `:8444`, and runs `docker compose up -d --remove-orphans`. `trame-hub` then binds both ports, and Traefik routes `/l/` to it. `trame-db` and its volume are untouched.
2. `deploy.sh` fails unless `/health` answers on `:8443`. Then check a desktop sync, a page link, and `docker logs trame-hub` for `ws: … connected`.
3. To roll back, run `docker rm -f trame-hub`, then `hub/deploy.sh` from the previous release's checkout. It restores Bun on `:8443` and the Rust hub on `:8445`. Tokens, rows and `change_log` are shared, so no data moves. Desktops built from this change no longer fall back to `:8445`. Against a rolled-back hub they still sync, but `/api/fleet` and artifact link sharing (`/api/artifacts/<id>/link`) reach Bun, which lacks them. Those calls fail until the hub is rolled forward again, or until the desktops are downgraded too.

`--candidate` selects an alternate Rust binary. `--baseline` can launch Bun from another checkout that still contains the legacy server. Use `--candidate-mint` if the alternate launcher needs a different token command. Run `python3 hub/parity.py --help` for details.
