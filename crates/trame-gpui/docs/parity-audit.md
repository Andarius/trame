# Parity audit: native app vs Trame v0.37.0 web

This audit compares the native app on `feat/parity-0.37` (3b2af53) with the v0.37.0 web reference, screen by screen, both running on the same isolated demo backend. It lists what is still different after the commit-by-commit port. Nothing here has been fixed: the list is input for the next fix agents.

## How it was captured

- **Route tour:** `scripts/headless.sh --tour --reference <app/web> --theme light|dark` drives both apps through the same 46 screens. The scripts are `scripts/capture-tour.py` and `scripts/capture-tour-reference.mjs`. The native app gets a private `HOME` and one seeded bot. The web app gets a fresh browser context for each screen.
- **Existing modes:**
  - `--dock` covers live agents, tabs, the tool stripe, menus, hover cards and the left-over list.
  - `--agents` covers the agent view, a recent session and All sessions.
  - `--bots` covers the bot pages.
  - `--charts` logs the web graph's zoom transforms, checks hover after Ctrl+\ slides the board under a still pointer, and captures both demo tables at rest and under a hovered row and header.
- **Code read:** every upstream file in scope was read against its port, to catch what a still image can't show: menu items, shortcuts, persistence and inert handlers. Each row was checked against both sources.
- **Ignored:** font anti-aliasing, relative ages that differ only because of capture timing, and web-only mechanics such as DOM node counts and xterm.js mounting.

### Side-by-side images

The images are under `.scratch/parity-audit/`, which is gitignored and stays in the worktree. Each image shows native on the left and web on the right.

| Files | Screens |
|---|---|
| `<theme>-<screen>.png` | Route tour: `home`, `board-display`, `board-views`, `board-filter-empty`, `list`, `list-display`, `graph`, `timeline`, `drawer`, `drawer-scrolled`, `card-full`, `card-full-scrolled`, `card-other`, `card-not-found`, `client`, `new-session`, `import`, `new-database`, `palette`, `palette-query`, `palette-terminals`, `sidebar-hidden`, `rail-tooltip`, `due`, `insights`, `explore`, `settings-{general,presence,agentview,hub,plugins,keymap,embeds,explore}`, `settings-general-scrolled`, `settings-plugin-notebook`, `diagnostics`, `agents`, `agents-new-terminal`, `agents-history`, `agents-bots`, `agents-bot-new`, `confirm`, `share`, `page`, `database` |
| `<theme>-dock-*.png` | Agents view with seeded agents |
| `<theme>-agentview-*.png` | Agent view and recent sessions |
| `<theme>-bots-*.png` | Bot pages |

Screens that were not captured:
- The welcome card, which needs a non-demo empty workspace.
- The refresh-error line and the update banner, which need a failing backend and an available update.
- Page edit mode (see the pending section below).
- The notebook plugin panel, which needs a running Jupyter (now `scripts/headless.sh --notebook`).

Dark mode showed the same differences as light, and no dark-only gap was found.

## Summary

The table has 182 rows:

| Severity | Rows |
|---|---|
| Missing feature | 40 |
| Wrong behaviour | 36 |
| Visual | 106 |

Pages, databases and the editor toolbar are not counted (see [Pending data port](#pending-data-port)).

Most of the gap comes from screens that were ported as simplified older layouts, not from v0.37.0 commits:

- **The card**, in both the side panel and the full card view. It has an explicit Save, no resume, no delete and no journal column.
- **The sidebar tree**: no starring, no sharing section, no drag to re-file and no live markers.
- **Shell affordances**: no selection bubble, no image or link previews and no pop-outs.
- **Update actions**: there is no way to update, rebuild or restart from the app.

### Top 10 missing features

1. **Resume a card in its agent.** The drawer and the card view lack the "Open in Claude/Codex · Trame terminal" split button: no agent pick, no open-as modes, no copy of the resume command. When the folder is missing, the missing-folder dialog doesn't exist either. The drawer only has "Open terminal".
2. **Card actions.** These are missing: "Delete session" (side panel footer and card view header), "Copy session id" and the "Full history" transcript dialog.
3. **Board multi-select.** There are no checkboxes, no shift-range selection, no floating selection bar and no bulk delete on board cards.
4. **Terminal palette.** Ctrl+Shift+P outside the Agents view does nothing, and the palette can't search open terminals.
5. **Update actions.** The banner, the rail and Settings › Updates have no Update now, Rebuild, Open release or Restart action, and no rebuild progress.
6. **Sidebar tree.** These are missing: the STARRED section and stars, SHARED WITH ME, drag to re-file a page, the hover "＋" for a new sub-page, live agent markers and the "N working · N needs you" footer.
7. **Shell affordances.** Selecting text shows no Copy / Reply bubble. Hovering an image path or a PR/Trame link shows no preview. The two settings that control these features are stored but have no effect.
8. **Pop-out windows.** You can't pop out the focused shell, a pane strip, a dragged-out tab, a project group, or the agents (by dragging them off the rail).
9. **Notebook plugin.** The embedded JupyterLab is replaced by a cell view: cells run, but can't be edited or saved.
10. **Views and bots.** The Views menu has no "Resume all N". Bots can't upload a picture, and Slack setup has no "Download icon".

## Differences

Each row names the screen, the difference, its severity, and the upstream file under `app/web/src/` at v0.37.0. Rows marked *visual* include wording changes.

| Screen | Difference | Severity | Upstream file | Status |
|---|---|---|---|---|
| Cross-cutting | Truncated text is clipped mid-glyph with no ellipsis (due rows, Explore search placeholder, sidebar rows) | visual | `app/DueList.tsx` | ✅ (renderer e04b4e7) |
| Cross-cutting | Inline code and links inside prose break onto their own lines (Explore empty state, notebook settings hint) | visual | `app/Explore.tsx` | ✅ |
| Cross-cutting | Modals sit centred on the window; upstream anchors them near the top (~150px) over the dimmed app | visual | `modals/modal-ui.tsx` | ✅ |
| Cross-cutting | Primary actions lack the ⌘↵ key hint (Create session, Create database, Import N sessions, Save settings) | visual | `modals/modal-ui.tsx` | ✅ |
| Cross-cutting | Footer text "Stored on this machine in settings.json" instead of "stored per-machine in settings.json (not synced)" | visual | `app/Settings.tsx` | ✅ |
| Rail | Extra copper "+" under ⌂ (open the current card as a workspace) whenever a card is open; upstream has none | visual | `app/WorkspaceBar.tsx` | ✅ |
| Rail | Sidebar toggle stays shown but does nothing on Explore and Insights (no column there); upstream disables it there | wrong behaviour | `app/Rail.tsx` | ✅ |
| Rail | Sessions icon not highlighted on page, database, card or client views | visual | `app/Rail.tsx` | ✅ |
| Rail | Due toggles a due column over the current view; port navigates to a "due" route that swaps the view for the board | wrong behaviour | `app/Sidebar.tsx` | ✅ |
| Rail | Due button hint "N this week, some late" missing | visual | `app/Rail.tsx` | ✅ |
| Rail | Update/restart button ("update to vX" ↑, "restart Trame to finish" ↻) missing from the rail | missing feature | `app/Rail.tsx` | ✅ |
| Rail | Sync dot has no tooltip (Synced / Sync pending… / Local only + node id) | visual | `app/Rail.tsx` | ✅ |
| Rail | Agents icon can't be dragged out to pop the agents into their own window; hint omits it | missing feature | `app/Rail.tsx` | ✅ |
| Rail | Agents badge ignores agents asking in Trame shells: shows the grey shell count (5) where upstream shows the amber needs-you count (1) | wrong behaviour | `app/Rail.tsx` | ✅ |
| App shell | Graph and Timeline show no query bar, Views or Display menu; Graph ignores the session query filter | wrong behaviour | `app/App.tsx` | ✅ |
| App shell | Board query, grouping, Compact and Hide-empty live in module memory only: lost on restart | wrong behaviour | `app/App.tsx` | ✅ |
| App shell | Welcome card "Skip" not persisted: the welcome card returns after a restart on an empty board | wrong behaviour | `app/App.tsx` | ✅ |
| App shell | Opening a card's spec page (palette, link) shows it as a plain page instead of redirecting to the card view | wrong behaviour | `app/App.tsx` | ✅ |
| App shell | A card marked done does not close its workspace tab | missing feature | `app/App.tsx` | ✅ |
| App shell | Closing the card view goes back in history or home instead of opening the card's story page | wrong behaviour | `app/App.tsx` | ✅ |
| App shell | Explore deep link from a page (pre-opened report, "← Retour à la page") not wired: no initialPath/onBack passed | missing feature | `app/App.tsx` | ✅ |
| App shell | Ctrl+Shift+P outside the Agents view does nothing; upstream opens the palette in terminals-only mode | missing feature | `app/App.tsx` | ✅ |
| App shell | Debug builds: "Reloaded · built …" pill on load missing | visual | `app/App.tsx` | ✅ |
| App shell | Floating SelectionBar (N selected · Delete · ✕) missing: list uses an inline bar, board has none | visual | `app/UpdateBanner.tsx` | ✅ |
| App shell | Missing-card state reads "This session is unavailable." with a close button, not "Session not found." | visual | `app/App.tsx` | ✅ |
| App header | Card view header lacks the story breadcrumb and spec-page icon; shows the card title only | visual | `app/AppHeader.tsx` | ✅ |
| App header | Card view top-bar actions "⧉ Copy session id" and "✕ Delete session" missing | missing feature | `sessions/Drawer.tsx` | ✅ |
| App header | Active workspace name breadcrumb ("Name ›" in copper) missing before the title | visual | `app/AppHeader.tsx` | ✅ |
| App header | Back/Forward buttons lack their shortcut tooltips (Alt+← / Alt+→) | visual | `app/AppHeader.tsx` | ✅ |
| App header | Sync button icon doesn't spin while syncing; flash shows "0↓ 0↑" not "up to date"; errors lack "Sync failed ·" | visual | `app/App.tsx` | ✅ |
| Sidebar | Project rows show an always-visible board-filter icon; upstream rows have hover-only ★ and ＋ instead | visual | `app/sidebar-tree.tsx` | ✅ |
| Sidebar | Tree twisties and "Show more" use a full-size ▸; upstream draws a 9px ▸/▾ that reads as a dot | visual | `app/sidebar-tree.tsx` | ✅ |
| Sidebar | STARRED section and per-row ★ star toggle missing | missing feature | `app/Sidebar.tsx` | ✅ |
| Sidebar | SHARED WITH ME section missing: guest-shared roots mix into PROJECTS/UNFILED | missing feature | `app/Sidebar.tsx` | ✅ |
| Sidebar | Drag a page onto a project/story or the UNFILED zone to re-file it: missing | missing feature | `app/Sidebar.tsx` | ✅ |
| Sidebar | Hover "＋" new sub-page button on tree rows missing | missing feature | `app/sidebar-tree.tsx` | ✅ |
| Sidebar | Live agent markers (working/waiting counts rolled up the tree) on tree and recent rows missing | missing feature | `app/sidebar-tree.tsx` | ✅ |
| Sidebar | Footer status "N working · N needs you" (click scrolls to Working now) missing | missing feature | `app/Sidebar.tsx` | ✅ |
| Sidebar | Expanded nodes and section folds are in-memory: reset on restart | wrong behaviour | `app/Sidebar.tsx` | ✅ |
| Sidebar | Opening a deep page doesn't auto-expand its ancestors (or archived folds) in the tree | wrong behaviour | `app/Sidebar.tsx` | ✅ |
| Sidebar | Story card rows include done cards, lack status/presence dots and active highlight, open the drawer not the card view | wrong behaviour | `app/sidebar-tree.tsx` | ✅ |
| Sidebar | Archived fold only at root, without "(N)" count or dimming; archived sub-pages show inline | wrong behaviour | `app/sidebar-tree.tsx` | ✅ |
| Sidebar | Recently modified rows: no active-page highlight and no ancestor-path tooltip | visual | `app/Sidebar.tsx` | ✅ |
| Sidebar | Database rows ignore the custom db icon (always ⌗) and the copper active icon | visual | `app/Sidebar.tsx` | ✅ |
| Working now | Card rows show a grey ● instead of the card's status-colored dot when no agent runs | visual | `app/WorkingNow.tsx` | ✅ |
| Working now | PR icon on cards that have a PR missing | visual | `app/WorkingNow.tsx` | ✅ |
| Working now | Agent row lacks the agent/harness icon | visual | `app/WorkingNow.tsx` | ✅ |
| Working now | Waiting agent row not highlighted (amber tint, italic text) | visual | `app/WorkingNow.tsx` | ✅ |
| Working now | Collapsed story with a waiting agent shows no amber dot | visual | `app/WorkingNow.tsx` | ✅ |
| Working now | Shell row click reveals that one shell instead of opening the card's terminals | wrong behaviour | `app/WorkingNow.tsx` | ✅ |
| Update banner | No action button (Update now / Rebuild now / Open release / Restart now): banner is informational only | missing feature | `app/UpdateBanner.tsx` | ✅ |
| Update banner | Rebuild progress bar, time-left estimate, last build line and update error text missing | missing feature | `app/UpdateBanner.tsx` | ✅ |
| Update banner | Texts differ: "Running v…", raw missing-plugin list, no rebuild/restart explanations | visual | `app/UpdateBanner.tsx` | ✅ |
| Session bar | "+ Add sort…" in the Display menu lacks its dropdown chevron | visual | `app/DisplayMenu.tsx` | ✅ |
| Session bar | Views menu lacks "Resume all N" (resume every card of the active view in Trame terminals) | missing feature | `sessions/SessionBar.tsx` | ✅ |
| Session bar | Query completion always targets the end of the text, ignoring the caret position | wrong behaviour | `sessions/SessionBar.tsx` | ✅ |
| Session bar | Suggestions lack leading face/status dot/project and story icons; tag suggestions not drawn as tag chips | visual | `sessions/SessionBar.tsx` | ✅ |
| Session bar | Query input has no syntax-help tooltip; placeholder drops "assigner:carlo" | visual | `sessions/SessionBar.tsx` | ✅ |
| Board | A query with no match adds a "No matching sessions" line above the columns; upstream shows the empty columns only | visual | `sessions/Board.tsx` | ✅ |
| Board | Multi-select checkboxes, shift-range selection and bulk delete missing on board cards | missing feature | `sessions/Board.tsx` | ✅ |
| Board | Stale chip ("stale · PR merged/closed" with ✓ done) missing on open cards | missing feature | `sessions/Board.tsx` | ✅ |
| Board | Tag chips show raw tag keys: no vocabulary label, namespace prefix or tag color | visual | `sessions/Board.tsx` | ✅ |
| Board | Story chip uses a Bookmark icon, not the page icon/glyph; a non-story anchor page chip can't filter | wrong behaviour | `sessions/Board.tsx` | ✅ |
| Board | Chip visibility per grouping differs: story chip shown in project lanes, project chip hidden in project lanes and compact | visual | `sessions/Board.tsx` | ✅ |
| Board | Lane headers all use a Diamond icon; upstream ◎ in project color or the story glyph by mark role | visual | `sessions/Board.tsx` | ✅ |
| Board | Card titles clamp to two lines; upstream wraps the full title | visual | `sessions/Board.tsx` | ✅ |
| Board | Card "terminal running" mark is a copper Terminal icon, not the green bordered "›_" chip. | visual | `term/ShellMarker.tsx` | ✅ |
| List | Session titles are regular weight; upstream titles are medium/semibold, rows are tighter | visual | `sessions/List.tsx` | ✅ |
| List | Sort headers show direction only, not the sort-order index (1▲, 2▼) | visual | `sessions/List.tsx` | ✅ |
| List | Location column: no colored project chip, › separator, story icon, dim anchor tail or active-filter highlight | visual | `sessions/List.tsx` | ✅ |
| List | Tag chips show raw keys without tag labels or colors | visual | `sessions/List.tsx` | ✅ |
| List | Touched shows a short age ("3d") instead of timeAgo; done rows' titles not muted | visual | `sessions/List.tsx` | ✅ |
| Graph | Peek panel: repo title lacks "#", no "· in <projects>" line, no per-status count chips | visual | `sessions/Graph.tsx` | ✅ |
| Timeline | Journal entries lack the agent icon before the agent name (and the "· " spacing) | visual | `app/Timeline.tsx` | ✅ |
| Timeline | Content is full width, no longer capped and centered at 1200px | visual | `app/Timeline.tsx` | ✅ |
| Drawer | Status and tags are two full-width selects ("Add tag"); upstream shows a status pill and a small ＋ tag chip under the title | visual | `sessions/Drawer.tsx` | ✅ |
| Drawer | Side panel shows the spec editor plus a duplicate dated row per due todo; upstream shows specs only in the docked panel and card view, each todo once | visual | `sessions/Drawer.tsx` | ✅ |
| Drawer | Resume / Open in agent split button (Claude/Codex, open-as modes, copy resume command, missing-folder dialog) missing; only "Open terminal" | missing feature | `sessions/Drawer.tsx` | ✅ |
| Drawer | "Full history" transcript dialog missing | missing feature | `sessions/Drawer.tsx` | ✅ |
| Drawer | "worked on by" names, live agent chips and card-view Agents summary (model, tokens, time) missing | missing feature | `sessions/Drawer.tsx` | ✅ |
| Drawer | Edits need an explicit Save (status too); upstream auto-saves on change/blur. Closing discards unsaved edits | wrong behaviour | `sessions/Drawer.tsx` | ✅ |
| Drawer | Ctrl/⌘+Enter save-and-close shortcut missing | missing feature | `sessions/Drawer.tsx` | ✅ |
| Drawer | "Delete session" missing from the side panel (footer) | missing feature | `sessions/Drawer.tsx` | ✅ |
| Drawer | PR field is a raw textarea plus URL buttons: no PR state chips, per-PR remove, "+N more" or add-on-Enter | visual | `sessions/Drawer.tsx` | ✅ |
| Drawer | Repo shows the raw local path; upstream shows a forge link (logo + owner/repo) | visual | `sessions/Drawer.tsx` | ✅ |
| Drawer | Journal entries are plain boxes: no timeline dots, presence pills, agent icons, or inline markdown in summaries | visual | `sessions/Drawer.tsx` | ✅ |
| Drawer | Linked page chips can't be unlinked (✕) | missing feature | `sessions/Drawer.tsx` | ✅ |
| Drawer | Spec page tags not merged into the card's tags, nor moved onto the card on first edit | wrong behaviour | `sessions/Drawer.tsx` | ✅ |
| Drawer | Story picker lists flat titles: no project chip, duplicate-title disambiguation, or the story's tag chips beside it | visual | `sessions/Drawer.tsx` | ✅ |
| Drawer | Title is a single-line input without the spec page's icon | visual | `sessions/Drawer.tsx` | ✅ |
| Drawer | Next step is a plain textarea, not the "▶ NEXT" click-to-edit monospace banner | visual | `sessions/Drawer.tsx` | ✅ |
| Drawer | Project picker options lack project icons; the chosen project isn't shown as a colored pill | visual | `sessions/Drawer.tsx` | ✅ |
| Drawer | Last touched shows a full locale timestamp, not relative time with the timestamp as tooltip | visual | `sessions/Drawer.tsx` | ✅ |
| Drawer | Header lacks the repo path tail and double-click-to-expand; footer "✓ Saved · auto-saves · esc to close" missing | visual | `sessions/Drawer.tsx` | ✅ |
| Card drawer · missing folder | "This card's folder isn't on this machine" dialog (choose folder, clone then open, open in home) missing. | missing feature | `term/MissingFolderDialog.tsx` | ✅ |
| Card view | Card view is the side panel stretched to full width: no two-column grid (fields + specs left, JOURNAL right) | visual | `sessions/Drawer.tsx` | ✅ |
| Client view | Session rows take two lines (title, then client chip and mono branch); upstream is one line: client, bold title, branch | visual | `sessions/ClientView.tsx` | ✅ |
| Client view | Project without an icon shows the ◎ glyph instead of a square in the project color | visual | `sessions/ClientView.tsx` | ✅ |
| Palette | Palette sits left of the window centre and lower; upstream centres it on the window | visual | `app/Palette.tsx` | ✅ |
| Palette | Open terminals can't be searched or jumped to from the palette (by name, agent, folder) | missing feature | `app/Palette.tsx` | ✅ |
| Palette | Session hits lack the status-colored dot, projects the colored dot; all pages show ◇ instead of their kind glyph | visual | `app/Palette.tsx` | ✅ |
| Due list | "Open terminal" for selected todos is disabled ("native terminal unavailable") though terminals now exist: inert | missing feature | `app/DueList.tsx` | ✅ |
| Due list | Clicking a todo on a card opens the side drawer, not the card view, and doesn't ring the todo | wrong behaviour | `app/DueList.tsx` | ✅ |
| Due list | Grouping is an always-visible select, not the hover-revealed group menu | visual | `app/DueList.tsx` | ✅ |
| Insights | The selected range (30 days) is a copper pill; upstream uses the neutral active segment | visual | `app/Insights.tsx` | ✅ |
| Insights | Stat tiles and fact boxes lose their explanatory hover hints | visual | `app/Insights.tsx` | ✅ |
| Insights | Agents and models rows show a grey circle instead of the agent's icon | visual | `app/Insights.tsx` | ✅ |
| Explore | "Select a report" is centred in the pane; upstream places it top-left | visual | `app/Explore.tsx` | ✅ |
| Explore | Search and file list sit in the main pane under the header; upstream puts them in the sidebar column, the header and preview to the right | visual | `app/Explore.tsx` | ✅ |
| New session modal | Generic placeholders ("Session title", "Branch", "Next step") replace "repo — short topic", "⎇ branch", "next step (imperative, one line)" | visual | `modals/modals.tsx` | ✅ |
| New session modal | Status picker lacks the colored status dot; footer hint "/project:track fills all of this…" missing | visual | `modals/modals.tsx` | ✅ |
| New session modal | Story options are flat titles: no ◇ icon, project chip or duplicate-title disambiguation | visual | `modals/modals.tsx` | ✅ |
| New database modal | Placeholder "Database name" replaces the examples; hint about adding columns from the "+" header cell missing | visual | `modals/modals.tsx` | ✅ |
| Import modal | Filter button is a plain "Filter" pill with no copper active state when a filter applies | visual | `modals/ImportClaudeModal.tsx` | ✅ |
| Share modal | "Create + copy link" is disabled with a linkBase hint; upstream keeps it enabled and flashes "set linkBase in settings.json first" | wrong behaviour | `modals/ShareModal.tsx` | ✅ |
| Share modal | No-guests hint drops the hub invite command (docker exec … invite "Name" node-id) | visual | `modals/ShareModal.tsx` | ✅ |
| Confirm dialog | No dimmed backdrop and the box opens mid-pane; upstream is a top-anchored modal over a dimmed app | visual | `ui/ui.tsx` | ✅ |
| Confirm dialog | Enter doesn't confirm: port modal handles Escape only, and the list's delete dialog autofocuses Cancel | wrong behaviour | `ui/ui.tsx` | ✅ |
| Confirm dialog | Clicking outside the list's bulk-delete confirm doesn't cancel it | wrong behaviour | `ui/ui.tsx` | ✅ |
| Confirm dialog | Confirm button is copper instead of the red destructive style | visual | `ui/ui.tsx` | ✅ |
| Empty states | EmptyState is always a centered text-sm box; upstream page = padded paragraph, inline = 11px faint span, block variant | visual | `ui/ui.tsx` | ✅ |
| Settings · Agent presence | Preview uses mock text rows (○/◌/▌ glyphs, red waiting) instead of real todo rows with ring, rail, activity line. | visual | `agents/PresencePreview.tsx` | ✅ |
| Settings · Agent presence | Labels/texts differ: "Pulsing chip + verb" is "Activity chip", description reworded; minute fields are plain text, not number inputs. | visual | `app/Settings.tsx` | ✅ |
| Settings · Embeds / Explore | An empty host or folder list shows only "+ Add"; upstream shows one empty input row with an example placeholder | visual | `app/Settings.tsx` | ✅ |
| Settings · Embeds / Explore | Help texts shortened: ignore syntax examples (name vs path vs glob) and embed iframe wording dropped. | visual | `app/Settings.tsx` | ✅ |
| Settings · Explore folders | Description runs past the column edge instead of wrapping | visual | `app/Settings.tsx` | ✅ |
| Settings · General | Updates lack Update now / Open release / Rebuilding… / "ready — restart" actions and rebuild progress. | missing feature | `app/Settings.tsx` | ✅ |
| Settings · General | Updates line shows "Trame backend vX" from status instead of "Trame vX" from the update check. | visual | `app/Settings.tsx` | ✅ |
| Settings · General | Terminal image preview size is stored but inert: no terminal reads it (no image preview exists). | wrong behaviour | `app/Settings.tsx` | ✅ image previews and their size setting (parity/agents2) |
| Settings · General | Terminal selection Plain / Copy-Reply toggle is stored but inert: no bubble exists. | wrong behaviour | `app/Settings.tsx` | ✅ |
| Settings · General | Terminal keys edits are saved but never applied; shells only get the two hardwired defaults. | wrong behaviour | `term/KeyBindingsSettings.tsx` | ✅ |
| Settings · General | Chosen avatar stored as the raw full-size data URI, not shrunk to an icon first. | wrong behaviour | `app/Settings.tsx` | ✅ |
| Settings · General | "Your name", "Demo workspace", "Terminal keys" and scale hints reworded or shortened ("applies instantly", demo banner exit note gone). | visual | `app/Settings.tsx` | ✅ |
| Settings · Keymap | "Reload the window" (Mod+R, F5) action missing from the keymap list (may be web-only). | missing feature | `app/KeymapSettings.tsx` | ✅ reload recreates the JS engine; shells reattach |
| Settings · Plugins | Plugin page adds a "‹ All plugins" link and boxes the plugin header; footer reads "Plugin settings are stored on this device." | visual | `plugins/PluginsPage.tsx` | ✅ |
| Settings · Plugins | Plugin page: no "ENABLED" label by the toggle; update notice is a bare link without install instructions. | visual | `plugins/PluginsPage.tsx` | ✅ |
| Settings · Plugins | Failed plugins lose the "failed to load:" prefix and the "fix plugins/wasm/, restart" guidance. | visual | `plugins/PluginsPage.tsx` | ✅ |
| Settings · Sync hub | Device token can only be pasted from the clipboard; no password field to type it. | wrong behaviour | `app/Settings.tsx` | ✅ |
| Settings · Sync hub | Status texts differ: no "Not configured — local-only" / "Saved in settings.json", test shows "Connected over TLS." not "✓ connected · TLS". | visual | `app/Settings.tsx` | ✅ |
| Diagnostics | Sparklines sit under the tile value instead of beside it; process hints wrap to a second line. | visual | `app/Diagnostics.tsx` | ✅ |
| Diagnostics | Cards grid fixed at 3 columns (no auto-fit); last sync shows "4m 12s ago" style instead of timeAgo. | visual | `app/Diagnostics.tsx` | ✅ |
| Plugin · Notebook | Embedded JupyterLab replaced by read-only cell view: cells run but can't be edited or saved; rich outputs absent. | missing feature | `plugins/notebook/Panel.tsx` | ✅ |
| Plugin · Notebook | Picked notebook forgotten on restart (kept in memory, not localStorage). | wrong behaviour | `plugins/notebook/Panel.tsx` | ✅ |
| Plugin · Notebook | Toolbar drops "started by Trame / attached · url" label; buttons renamed (Export report, Export HTML, Open in JupyterLab). | visual | `plugins/notebook/Panel.tsx` | ✅ |
| Plugin · Notebook settings | Field labels are sentence case, not small caps; "Saved." stays instead of fading after 1.5s. | visual | `plugins/notebook/Settings.tsx` | ✅ |
| New terminal dialog | Worktree rows lose the bordered copper "worktree of X" pill and the full path on the right. | visual | `term/NewTerminalDialog.tsx` | ✅ |
| New terminal dialog | Divider before "Other folder…" and its "file manager dialog" hint missing; keyboard-picked row has no copper ring. | visual | `term/NewTerminalDialog.tsx` | ✅ |
| New terminal dialog | Arrow keys don't move between folder choices once focus leaves the search box (Tab into list). | wrong behaviour | `term/NewTerminalDialog.tsx` | ✅ |
| Agents view · agent view | Streaming reply caret ▍ no longer pulses. | visual | `agents/AgentView.tsx` | ✅ |
| Agents view · dock | Bottom dock resize capped at 640px and 65% height instead of window height minus 120px. | wrong behaviour | `term/TerminalDock.tsx` | ✅ |
| Agents view · dock | Ctrl+Shift+P in a shell opens a bare "Find terminal" modal instead of the command palette's terminals mode. | wrong behaviour | `term/TerminalDock.tsx` | ✅ |
| Agents view · dock | Focused shell is marked seen even when the app window is unfocused, clearing "needs you" marks unseen. | wrong behaviour | `term/TerminalDock.tsx` | ✅ |
| Agents view · dock empty state | Claude/Codex start buttons on a card's empty view launch directly instead of opening New terminal with that agent preselected. | wrong behaviour | `term/TerminalDock.tsx` | ✅ |
| Agents view · dock panes | Pane strip pop-out button and dragging a tab or shell outside the window to pop it out are missing. | missing feature | `term/TerminalDock.tsx` | ✅ |
| Agents view · dock panes | Double-clicking a split divider no longer evens the split out; tooltip drops "double-click to even out". | missing feature | `term/TerminalDock.tsx` | ✅ |
| Agents view · dock panes | Split divider line no longer tints copper on hover, only while dragged. | visual | `term/TerminalDock.tsx` | ✅ |
| Agents view · dock tabs | Plain mouse wheel no longer scrolls the tab strip or pane strips sideways; needs Shift+wheel. | wrong behaviour | `term/TerminalDock.tsx` | ✅ |
| Agents view · dock toolbar | "Pop out the focused shell" toolbar button missing; no separate shell windows exist in the port (second-window feature). | missing feature | `term/TerminalDock.tsx` | ✅ |
| Agents view · history | Working turn's ✻ mark no longer spins. | visual | `agents/AgentHistory.tsx` | ✅ |
| Agents view · history | Prompts index text wraps wider than its column and is clipped at the right edge (agent view and recent session) | visual | `agents/AgentHistory.tsx` | ✅ |
| Agents view · hover card | Child hover cards don't break long paths/ids, and the /advices advisor table becomes unaligned flex rows. | visual | `term/ChildCard.tsx` | ✅ |
| Agents view · recent session | "Where you left off" replay is styled text, not a read-only terminal: no clickable/hoverable links, no Ctrl+= zoom. | visual | `term/ReplayTerminal.tsx` | ✅ |
| Agents view · sidebar | Group menu trigger uses lucide SlidersHorizontal; upstream draws its own vertical SlidersIcon | visual | `ui/GroupMenu.tsx` | ✅ |
| Agents view · sidebar | Project header "open in its own window" button and "N in their own window · show" links missing (TermGroupPopout). | missing feature | `term/TermCards.tsx` | ✅ |
| Agents view · sidebar | Group menu lacks the live list preview pane (sample agents laid out per grouping, spacing, tint, shells). | missing feature | `term/TermCards.tsx` | ✅ |
| Agents view · sidebar | Group menu closes after every pick and shows plain rows: no radio dots, section dividers or "group by:" tooltip. | wrong behaviour | `term/TermCards.tsx` | ✅ |
| Agents view · sidebar | Agent line time shows coarse 12s/3m/2h age instead of a ticking mm:ss clock and "waiting Nm". | visual | `term/TermCards.tsx` | ✅ |
| Agents view · sidebar | Extra × "Close agents" button in the AGENTS header, not in upstream. | visual | `term/TermCards.tsx` | ✅ |
| Agents view · sidebar | Failed /advices advisor icons are only faded, no longer greyscale. | visual | `term/TermCards.tsx` | ✅ |
| Agents view · terminal | Image paths in a shell show no hover thumbnail and no click-to-full-size preview. | missing feature | `term/TerminalView.tsx` | ✅ |
| Agents view · terminal | Selection Copy / Reply bubble (paste selection as > quote at the prompt) missing. | missing feature | `term/TerminalView.tsx` | ✅ |
| Agents view · terminal | Hovering a PR or Trame card/page/db link in a shell shows no preview card (LinkPreview). | missing feature | `term/LinkPreview.tsx` | ✅ |
| Agents view · tool stripe | Follow-ups window ignores hook presence "waiting", so items of agents asking via hooks don't show "needs you". | wrong behaviour | `term/AgentTools.tsx` | ✅ |
| Agents view · tool stripe | Session window values (long folder, model) no longer break anywhere; they overflow instead of wrapping. | visual | `term/AgentTools.tsx` | ✅ |
| Bots · Slack setup | "Download icon" (bot face PNG for the Slack app) missing in both the connected view and setup step 1. | missing feature | `agents/BotSlack.tsx` | ✅ |
| Bots · all bots | Outcome/sources/needs-you cards always sit three across; upstream stacks them on narrow panes (@container). | visual | `agents/AllBots.tsx` | ✅ |
| Bots · bot page | Settings tab ROLE field lacks the "22/120" character counter | visual | `agents/BotPage.tsx` | ✅ |
| Bots · bot page | Avatar menu can't upload or replace a picture, only remove one. | missing feature | `agents/BotPage.tsx` | ✅ |
| Bots · bot page | Settings tab IMAGE field missing for bots without a picture: no "Upload image…"/"Replace image…". | missing feature | `agents/BotPage.tsx` | ✅ |
| Bots · bot page | Overview and Settings grids never reflow: no two-column/stacked layout or 2×2 KPI tiles on narrow panes. | visual | `agents/BotPage.tsx` | ✅ |
| Bots · bot page | Bot Settings is no longer a form: Enter in a field doesn't save. | wrong behaviour | `agents/BotPage.tsx` | ✅ |
| Bots · wiring | Wiring diagram is clipped on panes under 680px instead of scrolling sideways. | visual | `agents/BotWiring.tsx` | ✅ |

## Pending data port

Another agent is porting `udb/`, `page/`, `editor/` and `md/` right now. These areas were therefore captured but not audited:

- **Databases**, every view: `<theme>-database.png`.
- **Pages** in read and edit mode. Only read mode was captured: `<theme>-page.png`.
- **The editor toolbar.**

These items were noticed in passing and should be checked again once that port lands:

- ✅ **Page header**: no ancestor breadcrumb, no ★ on the title, and no Full screen, Export or Delete actions. Only Share is there (`app/AppHeader.tsx`).
- ✅ **Database header**: no inline rename or icon picker, and the database's custom icon is never shown (`app/AppHeader.tsx`).
- ✅ **Project page**: the REPOS section ("No repos yet. Add the folders…") is missing (`page/ProjectRepos.tsx`).
- ✅ **Database table**: the toolbar shows Filter / Sort / Group / Columns where upstream has a single Display menu (`udb/DatabaseDisplay.tsx`). Commit cc3f213, merged into `feat/parity-0.37` after this audit's base, already addresses it.

## Final pass

The `parity/final` branch closed the rows above and swept every capture mode again against the v0.37.0 reference, light and dark. `scripts/headless.sh --final` drives what the tour couldn't: a reload (Mod+R) that keeps every shell and the view, palette hits on open shells, live markers on sidebar tree rows, caret completion in the session bar, the Copy / Reply setting migration, a shell marked seen only once its window has the keyboard, and the list's floating selection bar.

Fixed in the sweep: the client view's one-letter-per-line rows and the half-bold sidebar titles (GPUI text caching), a database rename with Enter that blanked the app, live agents on page todos, spec page tags on the card, the graph's framing, Explore's column width, rail tips, modal fields, page session rows, the IN PROGRESS header, code chip spacing, and the renderer classes the captures logged as unsupported.

Still different:

| Screen | Difference | Severity | Upstream file | Status |
|---|---|---|---|---|
| Database table | Every row shows its open button and each header its sort arrows; status cells carry a dot. Upstream shows the row icon on hover and plain status chips | visual | `udb/DatabaseTable.tsx`, `udb/cells.tsx` | ✅ header, rows and every cell type follow upstream's grid; row icon, ⤢, 💬, ↕ show on hover (parity/charts) |
| Page · database block | The block sits in a bordered card at the text column's width with an "N rows" count; upstream draws it unframed and wider than the text | visual | `page/PageDatabase.tsx` | ✅ (span sizing ported: the pane is the container, a database row spans `min(1400px, pane - 4rem)`; unframed title line) |
| Database · chart | The y axis steps by 2.5 (0–10) where upstream steps by 3 (0–12) | visual | `udb/ChartView.tsx` | ✅ recharts' nice ticks, category labels, monotone lines and pie layout ported (parity/charts) |
| Card view · specs | A wide table clips its cells to one line and shows 7 of 10 columns; upstream wraps cell text and scrolls sideways | visual | `md/MdTable.tsx` | ✅ (one auto grid of cells over CSS min-content text; it scrolls sideways and spans its row when wide) |
| Board | A story chip in a narrow column truncates its title; upstream wraps it inside the chip | visual | `ui/ui.tsx` (`ObjectiveChip`) | ✅ (text has a CSS min-content width, so it wraps inside the chip) |
| Sessions · graph | The graph opens about 1.4× closer than the web's | visual | `sessions/Graph.tsx` | ✅ the simulations agree; the web's dues load after its first layout and rebuild it at 1:1 around the origin, now ported (parity/charts) |
| Rail | After Ctrl+\ hides the sidebar, the hovered rail button's tip can stay until the pointer comes back | visual | `app/Rail.tsx` | ✅ GPUI hover listeners recheck at paint, so hover follows layout changes under a still pointer (parity/charts) |
| Agents view · hover card | "started 14:41" where the web reference says "started 02:41 PM" | visual | `term/ChildCard.tsx` | n/a: upstream follows the system locale; the reference browser runs en-US |

Captures, not gaps: shells created through the API after the native app started appear (WORKING NOW, dock tabs, project grouping) only after a reload, as they do in a web page loaded before them; relative ages and "working" presence that expired differ with capture timing.

## Re-verification on the final build (2026-12-09)

Main at e068d4b (trame-local v0.38.0), against the v0.38.0 web reference (`git archive v0.38.0 app/web`, built) and, for plugins and notebooks, the v0.38.0 web build with the same plugins. The v0.38.0 web changes (#566, #568, #570, #573, #574, #575, #576, #577) were ported in `parity/v038` (b2e9496).

All 27 headless modes that can run here pass: board, data, pages, previews, graph, editing, m7, plugins, webview, terminal, agents, idle-profile, bots, dock, tour, kit, windows, drawer, views, resume, notebook, popout, final, explore-perf, charts, caret and shell. `--package` was not run: it needs a 0.2.0 package.

The first pass failed 6 modes. Two were app differences, now fixed in fc1116d:

| Screen | Difference | Severity | Upstream file | Status |
|---|---|---|---|---|
| Rail | Due kept the sidebar after another rail item opened, and was forgotten on restart; upstream closes it when the rail moves on and remembers it (`trame:dueColumn`) | wrong behaviour | `app/Sidebar.tsx` | ✅ fc1116d |
| Page · HTML block | Coming back to a page reused its interactive HTML block's live document (Explore's webview parking, 6bd0198); upstream mounts a new one | wrong behaviour | `md/RichBlock.tsx` | ✅ fc1116d: only plain HTML documents (Explore reports) are parked |

The other four failures were checks still driving pre-v0.37 controls: the drawer's Save button and close id, the sidebar's project filter buttons, the mermaid "Open in browser" fallback, the terminal selection setting, saved views posted behind the app's back, and four Tab stops per table row. They follow the v0.37/v0.38 controls since bfc6736.

Not verifiable headless: the Explore hover preload with a real mouse. Notebook cell typing measures 120 ms from key to glyph in the `--plugins` capture, but the app draws the frame about 20 ms after the key; the rest is Lavapipe rasterizing the page's chart images (64 ms with `LP_NUM_THREADS=8`).

## Speed on the user's data (2026-12-09)

`report-v038g` (trame-nitro `perf/parity`, 5 GPUI launches at 8c24bec against final2's 4 Tauri v0.38.0 launches, 30 shells on a copy of the user's data): GPUI is faster on every hop, warm and cold. The last hop behind, agent view → session, went from 54.6 to 41.9 ms warm (Tauri 43.5; p90 44.2 vs 52.0).

Its press frame rebuilt 853 nodes, 650 of them under hidden boxes (the kept board and agent runs), because a focus change rebuilds the composer's region. The hidden board, each kept run and the agent transcript are now cached regions, and a region rendered inline is cached on the next frame (8c24bec): the press frame went from 12–20 ms to 7 ms. Skipping hidden subtrees instead (f8de74f, reverted) broke the `data` and `caret` checks. All 27 modes pass at 8c24bec.

Typing in a notebook cell, measured with real key events on the Intel GPU (key to changed glyph, 21 keys): GPUI 12.6/22.1 ms p50/p90 against Tauri's 16.9/18.7. Each key rebuilt the main pane's 396 nodes, 262 of them the hidden terminal dock's; the dock is a cached region since ed955ff (134 nodes, 13.3/18.5 ms). `report-v038h` reruns the hops on ed955ff: all within noise of v038g. The Explore hover preload, with a real Wayland pointer, fetches the report 100 ms into a hover.

## Links while Trame (GPUI) is open (2026-12-09)

Trame registers itself as the `trame://` handler, so links went to Trame, which refused while GPUI held the data, and `tramecli open` (POST /api/open) failed: GPUI accepted only `trame-gpui://` links and had no window channel for the backend. GPUI now accepts both and hands POST /api/open to its window (f219e2d). `install-trame-data.sh` makes `trame-gpui-trame --link` the handler, which opens each link in whichever app holds the data, and Trame when neither runs. The `tour` check drives both paths (`share`, `card-other`) and now fails when a step of the app fails.

## Browser links while Trame (GPUI) is open (2026-12-09)

`http://127.0.0.1:<port>/?page=…` links showed "Frontend not built": the backend serves `<exe dir>/web`, which the install never wrote. `install-trame-data.sh` now copies the installed Trame's web build there (`TRAME_WEB_DIST`, default `~/.cache/trame/build/app/web/dist`).

## Plugin logos and the webview check (2026-12-09)

The k8s logos (`/api/plugins/k8s/icon/<slug>`, fixed in 1c401ae) had no on-screen check: the plugins check runs offline with `autoLogos` off. `capture-plugins.py --logos` turns them on and lets the plugin reach the public icon CDN through a proxy that refuses every other host. It showed every workload and cluster logo as on the web but one: a cluster's logo in its column header. GPUI redrew only the first view to ask for an asset, and the sidebar had already asked for the same icon, so the column header's cached region kept its loading frame. Every waiting view is now redrawn (cb81e94); this also covers any image shown twice, such as an avatar on several cards.

The `webview` check failed in 2 of 5 runs, before and after the region changes: an HTML preview paints first at the default 96 px and grows to its content about 80 ms later (Trame's iframes also grow after load), and the check clicked inside that window. It now aims at the settled box (c59e739): 8 of 8 runs pass.

## Daily-use reports (2026-12-09)

On the user's data, after switching to Trame (GPUI):

- **Sub-agent spinner.** The Working-now row of a running sub-agent (`ForkState`) was a still arc; Trame spins it (`animate-spin`).
- **Page ⋯ menu.** Copy page id closed the menu without feedback, and Show as Markdown, Convert to session and Convert to user story were missing. As in Trame, Copy page id now says "Copied ✓" in the open menu, and the converts follow Trame's rules (not on a project, story or card's specs; no story under a story). The `pages` check drives all four (a story needs a project: the backend answers 400 otherwise).
- **Terminal link previews.** Hovering a `trame://card/…` link in a shell previews the card and a click opens it; the `terminal` check now covers both.
- **Page scroll.** A wheel notch marks the scroller's region dirty, so the whole page is laid out again on every scroll frame. On a copy of the user's 37-block page (9.2k characters), an edit-mode frame took 42–48 ms: taffy measured 1,300 text leaves 48,606 times. Paragraphs with inline formatting are a wrapping row of word boxes (`md-inline.tsx`), and the edit row's flex nesting multiplies their measures. The text column of an edit row is now a `contain-content` region, which lays its words out once at its own width: 24 ms (read mode stays at 21–25 ms). `capture-pages.py --scroll-page PAGE.json` times any page. The remaining cost is the word boxes themselves; one styled text per paragraph is the next step.
- **k8s views.** Infra, Apps and Capacity settle 300 d3-force ticks before drawing, synchronously: on the user's 480 workloads that froze the whole app 3–11 s per switch on Hermes (V8 and JavaScriptCore: 0.5–1.7 s). The label force compared every label box with every other; it now sweeps boxes sorted by x, with the same result on Hermes (checksums equal): Apps 9.5 → 5.8 s. The settle runs in 40 ms slices behind a "Laying out N nodes…" line, so the switch shows at once and the app stays responsive. The rest is d3's charge and collide forces, about 4× slower on Hermes than on a JIT; `capture-plugins.py --k8s-switch` with `TRAME_K8S_SNAPSHOT` times the switches at a saved state's scale.
- **JavaScript engines on the k8s layout** (764 nodes, 300 ticks, same bundle, load 6–9): Hermes `-O` bytecode 6.6–8.1 s, Static Hermes compiled without types 4.8–6.2 s, JavaScriptCore (Bun 1.4, plain or `--compile --bytecode`) 1.1–1.4 s, V8 1.25 s. Bun's bytecode only skips parsing; the speed is JSC's JIT, which an app gets by embedding JSC through JSI, not Bun. Static Hermes's typed mode needs Flow-typed sources, so d3 would have to be rewritten. The Hermes JIT is arm64-only and off in this build.
- **Where the time goes** (laptop, Hermes, `TRAME_GPUI_TRACE_PERF`, whose turn marks now carry `js_heap_mb` and `js_live_mb`). Page scroll is GPUI layout: 2,023 ms of frames (prepaint 1,617) against 152 ms of JavaScript. A k8s switch round was JavaScript: 13.2 s, 12.7 s of it d3 ticks, against 58 ms of commits and 458 ms of frames. A click hop is JavaScript 30 ms at p50 and 55 ms at p90 (43% and 70%), commits 0.9 and 2.9 ms, frames 37 and 91 ms. The JavaScript heap stays under 44 MB of the app's 476 MiB, so memory is not Hermes. On the M2, the k8s Apps layout took 8.5–8.7 s on Hermes, 6.0 s with its arm64 JIT, 0.89 s on JavaScriptCore and 1.38 s on V8.
- **Native force ticks.** d3-force's link, many-body, x/y and collide forces and the k8s label and ring forces run in Rust (`src/force.rs`) behind d3's API (`ui/src/force/native.ts`): for the sessions graph, and for the k8s graph through `globalThis.__trameGpuiForce`. Positions are bit-identical to d3 on Hermes, including its `Math.hypot`. A test replays d3's buffers on a synthetic graph, and fixtures from the user's k8s state and board (11 layouts) match exactly. On the user's data, the first switch to a k8s view lays out in 0.9 s instead of 4.2 s (Infra), 1.7–2.3 s instead of 7.3 s (Apps) and 0.9 s instead of 3.1 s (Capacity); the run's JavaScript time fell from 12.3 s to 1.0 s. The sessions graph on the user's board (274 nodes, 300 ticks) takes 61 ms instead of 1.05 s. The binary grows by 127 KiB.
- **Spinners in pixel checks.** With the sub-agent state spinning, the `windows` and `popout` checks never saw a still screen (their seed's sub-agent never finishes). `TRAME_GPUI_FREEZE_SPINNERS` draws spinners at rest for them.

## Native-only additions

The native app adds these. They are not parity gaps, and the fix agents should leave them alone unless told otherwise:

- Settings › General › Terminal text: hinting, contrast boost and font size.
- The palette's `>` command mode, announced in its placeholder.
