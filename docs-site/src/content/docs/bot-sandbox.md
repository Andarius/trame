---
title: Bot sandbox
description: How Trame isolates a bot's coding agent on Linux, and how bubblewrap compared with srt and nono.
---

A bot can run its agent in a sandbox, so that whoever may ask the bot in Slack cannot reach the
rest of your machine through it. The sandbox works on Linux, for Claude Code and Codex. Its switch
is in the menu of the mode chip at the top of the bot page.

A run that cannot be sandboxed is refused, with the reason. It never starts without the sandbox,
and it is never handed to a terminal.

## What the agent can reach

| | Inside the sandbox |
|---|---|
| Working folder | The bot's workspace, read-write, or a project folder you choose, read-only |
| Home | A new, empty home at each start (256 MB, in memory), plus the agent's own settings and sessions, kept per run |
| `/tmp` | Private, 512 MB |
| System | `/usr` and a few `/etc` entries (certificates, the loader cache, the time zone), read-only |
| Processes | Only its own; the host's processes are not visible |
| Environment | Cleared, except the variables Trame sets |
| Login | A copy of the access token, without the refresh token or other MCP servers' tokens |
| Network | Only HTTPS to the agent's API hosts, through Trame's proxy |
| Limits | 4 GB of memory, no swap, 512 processes, 2 CPUs |

A project folder you choose must be a real folder inside your home: not the home itself, a hidden
folder, Trame's data folder, or a path through a symbolic link. It is read-only so that nothing the
agent writes there runs later outside the sandbox.

| Agent | API hosts | Login |
|---|---|---|
| Claude Code | `api.anthropic.com`, `*.anthropic.com`, `claude.ai`, `*.claude.ai`, `*.claude.com` | A Claude account |
| Codex | `api.openai.com`, `auth.openai.com`, `chatgpt.com`, `*.chatgpt.com` | ChatGPT; an API-key login is refused, because the key would be readable inside the sandbox |

## Requirements

- `bwrap` (bubblewrap) on the `PATH`.
- `systemd-run` and a systemd user session, which apply the limits.
- `trame-sandbox-relay`, which ships next to the Trame binary.
- The agent logged in on this machine, as in the table above.

If one is missing, the run is refused with the reason.

## How the network works

```mermaid
flowchart LR
  A[Agent, in the sandbox] -->|proxy on 127.0.0.1:3128| R[trame-sandbox-relay]
  R -->|Unix socket| P[Trame's proxy]
  P -->|HTTPS tunnel| H[The agent's API hosts]
```

The sandbox has no network of its own, only its loopback. The agent's proxy setting points at port
3128 there, where `trame-sandbox-relay` passes each connection to Trame's proxy over a Unix socket.
The proxy:

- opens only HTTPS tunnels (`CONNECT`), and only to the agent's listed hosts, by name: IP addresses
  are refused;
- refuses a listed name that resolves to this machine or to a private network;
- checks that the TLS server name in the tunnel is the tunnel's host, so a shared front such as a
  CDN cannot carry another site.

Each refusal shows as a note in the run.

## Why bubblewrap

Three sandbox engines were measured on the same machine, with the same policy, running Claude Code:
[bubblewrap](https://github.com/containers/bubblewrap) (Linux namespaces),
[srt](https://github.com/anthropics/sandbox-runtime) (Anthropic's sandbox runtime,
bubblewrap plus a network filter) and [nono](https://github.com/nolabs-ai/nono) (Landlock, no
namespaces). Ubuntu with kernel 6.17, bwrap 0.9.0, srt 0.0.83, nono 0.83.0, Claude Code 2.1.335,
3 December 2026.

### Round 1: the engines as they ship

| Check | bubblewrap | srt | nono |
|---|---|---|---|
| Start-up | 9 ms | 152 ms | 130 ms (60 ms to 1.9 s across runs) |
| Workarounds needed to run | none | four | a temp folder for Claude |
| Other folders in the home hidden | yes | yes | yes |
| Files outside the run folder: create | blocked | blocked | blocked |
| Files outside the run folder: change the timestamp | blocked | blocked | **allowed** |
| Host's `/tmp` hidden | yes | **no**, read-only | yes |
| Host's processes hidden | yes | yes | **no** |
| Secret environment variable hidden | **no** | **no** | **no** |
| Desktop session bus (keyring) unreachable | **no** | **no** | **no** |
| Other hosts, proxy bypass, direct IP blocked | **no** | yes | yes |
| Service on the host's `127.0.0.1` unreachable | **no** | yes | yes |
| Claude Code answers and runs a shell command | yes | yes | yes |

srt did not start with its default settings: Ubuntu's AppArmor profile for unprivileged
bubblewrap denies the nested user namespace that its socket filter needs, and with the filter off
the session bus stays reachable. It also needed a real `rg` binary, read access to its own install
and a pre-created `/tmp/claude`. Raw bubblewrap had no network filter at all, and no engine
cleared the environment or hid the session bus on its own.

### Round 2: bubblewrap with a proxy, against nono

The second round gave bubblewrap what it lacked in round 1: a cleared environment, no session
bus, systemd limits and a host-side allow-list proxy, the design Trame ships. It ran against nono,
with and without its `--isolate` option; network results came from host-side listeners that
count contacts. bubblewrap has one more check than nono: that nothing goes out once its proxy is
killed.

| | bubblewrap + proxy | nono | nono `--isolate` |
|---|---|---|---|
| Checks with the wanted result | **57 / 57** | 42 / 56 | 44 / 56 |
| Start-up, median | 30 ms | 45 ms | 49 ms |
| Start-up, 95th percentile | 37 ms | 51 ms | 56 ms |
| Engine memory per session | 7.5 MB | 19.7 MB | 20.5 MB |

What nono allowed in both modes:

- changing the permissions, timestamp or extended attributes of a file outside the run folder;
- reading the host's process list and a host process's command line;
- through its proxy, an allow-listed name that resolves to `127.0.0.1` or to the local network,
  and an allow-listed site on port 80 when the list says 443;
- writing 128 MB into `/tmp`, and using a full core, past the caps set;
- a detached child that survives a hard kill of the engine.

Without `--isolate` it could also write into the host's `/tmp`. Python's `multiprocessing` failed
in both modes, and a local server on the sandbox's own `127.0.0.1` failed without `--isolate`.

bubblewrap with the proxy blocked every one of these, and started fastest. Trame's proxy runs
inside the app, so the sandbox adds one small binary, the relay, and no daemon.

## Limitations

- Linux only: on macOS, a sandboxed run is refused.
- Claude Code and Codex only. Other agents refuse the sandbox.
- The access token is inside the sandbox: the agent can read it, until it expires.
- The benchmark ran Claude Code as its only real agent, and tested a prototype of the proxy. It
  did not measure whether a refused name is looked up in DNS first, streaming latency or
  throughput.
