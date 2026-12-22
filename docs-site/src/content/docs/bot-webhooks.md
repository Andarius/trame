---
title: Bot webhooks
description: Start a Trame bot from a GitHub or GitLab event, through your hub or straight to your machine with Tailscale Funnel.
---

A bot webhook starts a bot when something happens elsewhere: a push, a failed pipeline, a comment.
GitHub, GitLab and any service that can send JSON can call it. A webhook has an address on your
machine only, until you give it a public one, in one of two ways:

- **Through your hub.** Deliveries wait on the hub while Trame is closed. This needs a
  [sync hub](../sync-walkthrough/) that the internet can reach.
- **Over Tailscale Funnel.** Deliveries come straight to your machine, while Trame runs. This needs
  no server, only [Tailscale](https://tailscale.com/kb/1223/funnel) on the machine that runs Trame.

| | Hub | Tailscale Funnel |
|---|---|---|
| Trame closed or offline | keeps up to 50 deliveries per webhook, for 24 h | the delivery fails; send it again from GitHub or GitLab |
| Bot already at 4 runs | tries again every minute | answers 429; send it again |
| Largest delivery | 256 KB | 1 MB |
| Most deliveries | 20 a minute and 300 a day per webhook | 8 at the same time |
| Secrets that leave your machine | the GitLab token and the generic secret, stored with each waiting delivery | none are stored |

## Add a webhook

1. Open the bot's **Wiring** tab and choose **Add webhook**.
2. Pick GitHub, GitLab or Generic, and the events to react to. Turn off **Trigger on failing checks /
   pipelines only** for pushes, pull requests and comments: with it on, only failed checks and
   pipelines start the bot.
3. Choose **Turn on hub URL** or **Turn on Funnel**, then **Copy URL**.
4. Choose **Copy secret** (**Copy token** for GitLab).
5. Save both on the other side:

| | URL and secret go in | Settings |
|---|---|---|
| GitHub | repository → Settings → Webhooks → Add webhook | content type `application/json`, the same events |
| GitLab | project → Settings → Webhooks | the token in **Secret token**, the same events |
| Generic | your own `POST` request | the secret in the `x-trame-hook` header |

GitHub sends a `ping` when you save. **Deliveries** on the webhook's card then shows `pong`, with
`hub` or `funnel` as the way it came.

A generic call sends the prompt as `text`, and optionally who asks as `from`:

```bash
curl -X POST "<WEBHOOK_URL>" \
  -H "x-trame-hook: <YOUR_SECRET>" -H "content-type: application/json" \
  -d '{"text": "Summarize the nightly build log", "from": "nightly"}'
```

## What starts a run

A delivery starts a run when its signature is right and it passes every filter that is set. Author
and branch filters match any part of the name, and take several values separated by commas.

The bot gets the event as text, after the webhook's prompt prefix:

| Event | What the bot reads |
|---|---|
| `push` | branch, author, the last 10 commit titles, compare link |
| `pull_request`, `merge_request` | number, title, action, link, branch, author |
| `workflow_run`, `check_suite`, `check_run`, `pipeline`, `job` | name or number, result, link, branch |
| `issue_comment`, `pull_request_review_comment`, `note` | author, link, the first 1,200 characters |

A bot has at most 4 open runs. When it is full, a new event stops the run that has been idle longest,
among those started by a webhook or a schedule. A run you wrote to is never stopped.

The card keeps the last 30 deliveries:

| Status | Meaning |
|---|---|
| `started` | a run started; the row links to it |
| `ignored` | a filter left it out; the row says which |
| `duplicate` | this delivery already started a run |
| `rejected` | wrong signature or token |
| `disabled` | the webhook is switched off |
| `error` | the run could not start; the row says why |

## Tailscale Funnel

Funnel is open while Trame runs and at least one webhook uses it. It closes with Trame, even after a
crash. Trame publishes a listener that takes webhook deliveries and answers 404 to anything else; the
app's own port stays private. Your other Funnel and Serve addresses are left as they are.

`funnelPort` in `~/.local/share/trame/settings.json` sets the public port: `8443` (the default), `443`
or `10000`, the three that Tailscale allows. It is part of the URL, so save the new URL in GitHub or
GitLab after a change. A change applies the next time Funnel opens.

| The card says | Cause | Fix |
|---|---|---|
| `Tailscale is not installed on this machine` | no `tailscale` command was found | install Tailscale, then choose **Retry** |
| `Allow Funnel for this machine in Tailscale first` | your tailnet has not allowed Funnel here | choose **Allow Funnel** and approve it in the browser |
| `… listener already exists for port 8443` | another program uses that port on Tailscale | set `funnelPort` to a free port, then choose **Retry** |

## Security

- Trame checks the signature on your machine, before anything starts. Secrets live in
  [`secrets.json`](../configuration/#local-secrets) and are never exported.
- Whoever can open a pull request or comment can put text in front of the bot. Set an author filter
  on public repositories, and turn on **Run in a sandbox** for a bot that acts without asking.
- To replace a leaked secret, choose the rotate button beside **Copy secret**. The old one stops
  working at once. To replace a leaked URL, turn the address off and on again.

## Limitations

- A personal GitHub account has no webhook for all of its repositories: add the URL to each one. An
  organization webhook covers all of the organization's repositories.
- Trame remembers the last 256 deliveries to spot duplicates, until it restarts.
