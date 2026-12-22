tramecli config — export and import portable Trame configuration (zero secrets)

  tramecli config export [file] [--scope settings,rules,bots] [--bot <name>] [--url <base>]
      Export portable settings, board rules, and bots (with avatars and own-workspace files)
      as JSON. Prints to stdout when no file is given. Secrets live in ~/.config/trame/secrets.json
      and are never exported.

  tramecli config import [file] [--bot <name>] [--dry-run] [--replace] [--url <base>] [--json]
      Import a JSON bundle (or read stdin). Matches bots and rules by name, keeping existing
      bot hook secrets and Slack connections. `--dry-run` validates and reports changes without
      writing; `--replace` removes extra files from imported bot workspaces.

Examples:
  tramecli config export trame-config.json
  tramecli config import trame-config.json --dry-run
  tramecli config export --bot bot-creator --url http://127.0.0.1:41234 | tramecli config import
