tramecli agent — start, follow and message agent-view runs, here and on your other machines

  tramecli agent list [--json]          the runs: id, provider, status, folder
  tramecli agent send <run> <text…>     queue a message for that run (`-` reads stdin)
  tramecli agent send --peer <peer> <text…> [--json]
                                      deliver a message to a configured relay peer (`-` reads stdin)
  tramecli agent hook <run> [--json]    a curl command a hook can post with

On another of the user's machines:

  tramecli agent machines [--json]      what each allows: its agents and repos
  tramecli agent start --on <machine> --in <repo|folder> [--agent <name>] [--count <n>]
                       [--model <model>] [--shared] <prompt…|->
  tramecli agent read <run>… --on <machine> [--wait [seconds]] [--json]
  tramecli agent list --on <machine> [--json]
  tramecli agent send <run> --on <machine> <text…|->

Options go before the prompt; quote a prompt that holds one.

`start` works for every agent that machine has: claude, codex, gemini (agy), vibe, pi;
without --agent it takes the first it lists. Each agent gets the prompt and a git
worktree of its own, on a new `agents/…` branch at the commit checked out in that repo;
--shared puts them all in the folder itself, for work that changes no file. With --count
(20 at most) each is told which one it is ("You are agent 3 of 10"): say in the prompt how
to split the work, or call `start` once per task. Exit 1 when one didn't start.

`send --on` reaches the agents started from another machine, except one the user switched to
a mode that approves everything.

`read` prints where each run stands and its answer to the last prompt; --wait returns once
none is working any more, or after 300 s (exit 2: call it again). Exit 1 when one failed,
with the reason, such as an agent that is signed out there: tell the user. "waiting for the
user" means an approval: the user gives it in Trame. Never try to answer it or work around it.

The user allows this per machine in Settings › Agents (Your other machines: Control). A
mode that approves everything is refused there. The runs keep going when this computer
sleeps, and stay in the user's agents list until closed.

A message waits in the run's inbox and starts a turn at its next idle moment:
never mid-turn and never over a pending approval. The run sees "Message from
<sender>:" before the text, and the transcript labels it. Run from inside an
agent-view run, `send` includes that run's ID (`TRAME_AGENT_RUN`), so the
receiver can answer with `tramecli agent send <your run> …`. A run holds at most 20
waiting messages; more are refused.

`send --peer` uses the local agent relay. It returns the relay's delivery ID when
the peer accepts the message. A reply from an agent-view run carries its run ID.

`hook` prints the run's own secret: it opens that run's inbox and nothing else,
and survives app restarts.
