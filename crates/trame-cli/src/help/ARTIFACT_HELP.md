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

The HTML is one self-contained document (inline CSS and JS, up to 512 KB). It runs
sandboxed on an opaque origin: scripts, forms, modals, popups and downloads work,
Trame's own API and localStorage do not. `window.trame.storage` keeps what the user
does instead; it is shared by every version and syncs to the user's other machines:

  await trame.storage.set("picks", {size: "M"})    any JSON; null removes the key
  const picks = await trame.storage.get("picks")    null when the key is unset
  const drafts = await trame.storage.list("draft:") {key: value} of the keys under a prefix
  await trame.storage.remove("picks")

Up to 64 KB a key and 1 MB an artifact. `tramecli artifact state` reads it back.

Prints `ok: artifact <id> v<n> — trame://artifact/<id>`; report that link (it opens
the desktop app on the artifact). Needs the running Trame app: artifacts sync to the
hub but are not served by it.
