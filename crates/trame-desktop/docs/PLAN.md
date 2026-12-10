# Trame on GPUI + Hermes (rewrite)

Rewrite Trame's desktop UI as one native binary: GPUI paints a React 19 UI running on Hermes
embedded via JSI; the existing `trame-local` backend runs in process (the workspace crate).
This plan predates the move into Trame as `crates/trame-desktop`. Design: `ARCHITECTURE.md`.

## Milestones

- **M0 Plan** — architecture, milestone plan, this page.
- **M1a Host skeleton** — repo builds Hermes (pinned rev) + bridge, GPUI window, JSI ops buffer,
  React reconciler ported from gpuix, retained tree renderer with div/text/button + className
  (Tailwind subset) + style, events, timers, microtasks; headless screenshot harness.
- **M1b Element set** — input/textarea with IME and selection, scroll containers, images, icons
  (lucide path data), focus + tab order, keyboard shortcuts, clipboard, portals for menus /
  popovers / tooltips / modals, drag events, hover/focus variants; a gallery screen exercising
  each, screenshot-verified.
- **M2 Data layer** — trame-local in process on isolated data, host fetch / WebSocket /
  EventSource for JS, port of `api.ts` + `query.ts`, demo data seeding, live updates.
- **M3 Board** — app frame (rail, sidebar, header), sessions board (kanban, cards, drag between
  columns), card drawer, agents sidebar, on real-shaped data. **Checkpoint: stop for review.**
- **M4 Terminal** — native terminal element (`alacritty_terminal` + GPUI), pty over trame-local's
  `/api/term/<id>/ws`, terminal dock, panes, links.
- **M5 Pages (read)** — page tree, markdown/block rendering, chips, tables, folds, tabs, cards
  fences, comments display.
- **M6 Page editing** — native block editor (text blocks, toolbar, slash menu, drag), comments,
  decision fences, code blocks with highlighting.
- **M7 Databases, charts, insights, settings** — user databases (table/board/chart views, cells,
  property editor, row panel), charts on a canvas element, insights, timeline, settings,
  diagnostics.
- **M8 Plugins** — replacement for `@trame/web-api` frontends (plugins ship a JS bundle evaluated
  in the same Hermes runtime against a versioned host API); notebook-cells panel as the proof.
- **M9 Packaging + comparison** — Linux deb/AppImage, then macOS dmg; size / RSS / idle CPU /
  input latency versus the Tauri app.

## Decisions needed from the user (later)

- mermaid / excalidraw / HTML blocks have no DOM: render as source + "open in browser", or invest
  in native renderers?

## Next (in this order)

- [x] M0 Plan: ARCHITECTURE.md, milestone plan, plan page
- [x] M1a Host skeleton: Hermes + JSI bridge + reconciler + renderer core + headless screenshots (92f7137)
- [x] M1b Element set: inputs/IME, scroll, images, icons, focus, keys, clipboard, portals, drag (40f4deb)
- [x] M2 Data layer: in-process trame-local v0.35.4, fetch/WebSocket/SSE host, api.ts port, isolated demo data (186c762, merged 70f689c)
- [x] M3 Board: app frame, kanban board, card drawer, agents sidebar (b622d61, checkpoint)
- [x] M4 Native terminal: alacritty_terminal + GPUI, pty WS, dock/splits/cards; idle board CPU 1.3 % → 0.43 % (f8e36e0, 7dc1ab9)
- [x] M5w Embedded WebKit previews for mermaid/excalidraw/HTML blocks, source fallback (0efe299)
- [x] M5 Pages read view (e338d0c, ec0d62e)
- [x] M6 Page editing: native rich-text blocks, slash menu, toolbar, drag, undo, autosave, comments, decisions, WebKit rich blocks (3bc7dc2, ff5c374, 390f2b4)
- [x] M7 Databases, charts, insights, settings, palette, graph, modals; windowed long tables (a2fd7e8, 8749e1b)
- [x] M8 Plugin UI story: plugin bundles evaluated in Hermes against a native web-api; notebook + Deployments bundle verified (d295516)
- [x] M9 Linux deb + AppImage, macOS plan (docs/PACKAGING.md), bundled Inter + JetBrains Mono, comparison vs Tauri v0.35.4 (efbd3e3)
