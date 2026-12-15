tramecli artifact — publish an interactive HTML app to Trame's Artifacts, keep its versions, read what it saved

Pipe ONE JSON object on stdin (or pass it as the single argument):

  create:  {title, html|html_file, note?, session_id?|project_id?|repo_path?}
    Without session_id or project_id it files under the project owning the
    current working directory (repo_path overrides it); a card's artifact files
    under the card's project.
  version: {artifact_id, html|html_file, title?, note?}
    Publishes the HTML as the next version; earlier versions stay and can be
    restored from the app.

  tramecli artifact list                     every artifact, newest change first
  tramecli artifact state <id> [--key <k> | --prefix <p>]
                                             what the artifact saved, as one JSON object
  tramecli artifact share <id> [--version <n> | --latest] [--private]
                                             a read-only link (anyone with it can view)
  tramecli artifact unshare <id>             revoke every link of the artifact

The HTML is one self-contained document (inline CSS and JS, up to 512 KB). It runs
sandboxed on an opaque origin: scripts, forms, modals, popups and downloads work,
Trame's own API and localStorage do not. `window.trame.storage` keeps what the user
does instead; it is shared by every version and syncs to the user's other machines:

  await trame.storage.set("picks", {size: "M"})    any JSON; null removes the key
  const picks = await trame.storage.get("picks")    null when the key is unset
  const drafts = await trame.storage.list("draft:") {key: value} of the keys under a prefix
  await trame.storage.remove("picks")

Up to 64 KB a key and 1 MB an artifact. `tramecli artifact state` reads it back.

`trame.fetch(url, {method, headers, body})` calls an HTTP API through Trame and
resolves to a standard Response, so the API needs no CORS. The body is a string; only
the headers the artifact sets are sent. Calls are limited to the hosts in Settings ›
Artifacts: the user is asked once before a new host, and local addresses (localhost,
127.0.0.1, 192.168.x.x…) work only once added there. 30 s timeout, 5 MB response.
A plain fetch() still works for APIs that allow any origin.

Prints `ok: artifact <id> v<n> — trame://artifact/<id>`; report that link (it opens
the desktop app on the artifact). Needs the running Trame app.

`share` syncs the artifact, then the hub mints a link and prints
`ok: artifact <id> shared read-only (v<n>) — <linkBase>/l/a/<token>` (just `/l/a/<token>`
when no `linkBase` is set). Anyone with it sees that version and the saved state as of
each visit; it stays live until `unshare`.

  (no option)    the current version, kept after new ones are published
  --version <n>  version n; 404 when the hub has no such version
  --latest       follows new versions; prints `(the latest version)`
  --private      also prints `passcode: xxxx-xxxx-xxxx`; the link asks for it once
                 per browser, then remembers it for 30 days

On a shared link `trame.storage` only reads (set and remove reject), `trame.readOnly` is
true, and `trame.fetch` is the browser's own `fetch`: it reaches only APIs that allow any
origin (the page's origin is `null`), with no host list and no 30 s or 5 MB limit.
Fails offline, and with 404 when the artifact has not reached the hub. Share only when
the user asked to; give them the passcode with the link.
