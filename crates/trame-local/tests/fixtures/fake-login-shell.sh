#!/bin/sh
# DESCRIPTION
# Stands in for the user's login shell in the agent tests: its profile prints noise and puts the
# fake agent CLIs on PATH, as a profile adding ~/.local/bin would, then it runs the command.
# USAGE
# fake-login-shell.sh -l -i -c '<command>'
set -eu
here=$(cd "$(dirname "$0")" && pwd)
echo "profile noise"
shift 3
PATH="$here/login-bin:$PATH" exec /bin/sh -c "$1"
