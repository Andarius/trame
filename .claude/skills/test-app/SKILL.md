---
name: test-app
description: Start, reload and stop the Trame desktop app built from the current checkout, on isolated dev data. Use when asked to open, run, launch or restart the test app, or to try a change in the desktop app.
---

# Test app

`just dev` builds Hermes and the UI bundle, then runs the GPUI desktop app from this checkout (`crates/trame-desktop/scripts/dev.sh`).
It uses an isolated demo workspace under `crates/trame-local/.scratch/gpui-<worktree>/demo` (its own Postgres, random port), never the user's real Trame on `~/.local/share/trame`. The script prints the root on start.

## Start

Run it in the background; the first build takes a few minutes:

```bash
just dev > .scratch/test-app.log 2>&1
```

It is ready when `port.json` appears in the printed root (`Isolated Trame root: … (port file: …)`); wait for it with a bounded loop, not repeated sleeps.

## After a change

- UI (`crates/trame-desktop/ui/src`): rebuild the bundle the dev build loads from disk (`node ui/build.mjs .scratch/ui/gallery.js` in `crates/trame-desktop`), then Ctrl+R or F5 in the window.
- Rust (`crates/`): quit the window and run `just dev` again.

## Stop

Quitting the window stops the app and its backend, and hangs up any embedded terminals. Delete `.scratch/test-app.log` when done.

## Cautions

- Opening the dev port in another browser takes over any embedded terminal shown there: the desktop window then says "Opened in another window". Check `GET /api/term` (with the `x-trame-term` token from `GET /api/term/token`) before loading the page elsewhere.
- Seed test cards through the dev backend's API (`POST /api/sessions`), never with tramecli, which writes to the real app.
- Headless alternative for API or browser-only checks: `just serve` (same isolated data, no window).
