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
Trame's own API does not.

Prints `ok: artifact <id> v<n> — trame://artifact/<id>`; report that link (it opens
the desktop app on the artifact). Needs the running Trame app: artifacts sync to the
hub but are not served by it.
