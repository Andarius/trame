tramecli rules — list, save or delete the status rules (WIP limits, transitions)

  tramecli rules [--json]                 list the rules, each limit with its current count
  tramecli rules save '<json>' | -        create a rule, or update one by its "id"
  tramecli rules rm <rule id>             delete a rule

A rule is {name, count, limit} or {name, from, to}:
  {"name":"WIP Soren","count":"project:soren status:active,paused,blocked","limit":5}
  {"name":"No going back","from":["terminal"],"to":["open"]}
`count` is a board query (`tramecli query`) using only status, tag, project, story, branch,
repo, agent and title. `from`/`to` take status keys, `*`, `terminal` or `open`. Rules are
stored in Trame's database and sync to your other machines. They only warn: a status move
or track that breaks one still saves, and its note gets a `Rule "<name>": …` line.
