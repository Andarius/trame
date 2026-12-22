tramecli archive — fold a page (a user story, a doc) or an agent session away

  tramecli archive <page-id | page URL>             page status → archived
  tramecli archive --restore <page-id | page URL>   page status → open
  tramecli archive session [id] [--source claude|codex|agy|vibe] [--restore] [--force]

Archived pages leave the sidebar tree and the story pickers; their cards and content
stay. Same as the page header's status picker (POST /api/pages/<id> {"status": …}).
Pages have only these two statuses — finished work is a card tracked `done`, so
archive a story once all its cards are done. --json prints {id, status}.

`archive session` archives an agent conversation (the current session when `id` is
omitted, via ANTIGRAVITY_CONVERSATION_ID, CODEX_THREAD_ID or CLAUDE_CODE_SESSION_ID)
and closes any Trame shell or agent run for it — immediately if asleep or targeting
another session, or once idle when archiving the caller's own live session. It refuses
while any linked card is still in a non-terminal status unless `--force` is passed.
Requires the running Trame app. --json prints {id, source, archived, closed, closing_on_idle}.
