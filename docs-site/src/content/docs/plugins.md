---
title: Plugins
description: Install out-of-tree native plugins, as programs of their own or built into Trame.
---

A Trame plugin is a Rust module and a React frontend in its own GitHub repo. It runs in one of
two ways:

- **As its own process.** A plugin with a `Cargo.toml` and a `src/main.rs` builds alone, in
  seconds, and any Trame runs it, the official releases included. Trame is never rebuilt for it.
- **Built into Trame.** Every plugin can also compile into the app. This needs a build of Trame
  that includes it, and a rebuild for each update.

## As its own process

### Install

You need a Trame checkout, the plugin's repo beside it, Node.js 22.18+, npm and Rust. From the
Trame checkout:

```bash
npm ci --prefix app/web
just plugin-install ../trame-k8s
```

This builds the plugin, puts it in `~/.local/share/trame/plugins/native/<id>/` and has the
running Trame start it. The command ends with `running` once the plugin answers. Then reload
Trame's page to load the plugin's frontend, and enable it in Settings → Plugins.

### Update

Run `git pull` in the plugin's repo, then the same `just plugin-install` command. Trame keeps
running; only the plugin is unavailable while it restarts.

If the new version does not start, the command puts the previous one back, starts it and prints
why the new one failed.

Settings → Plugins shows when a plugin has a newer release. "Update now" updates Trame and the
plugins built into it, never a plugin that runs as its own process.

### Remove

Delete `~/.local/share/trame/plugins/native/<id>/` and restart Trame.

### What is in the folder

| File | Holds |
|---|---|
| `plugin` | the program |
| `plugin.json` | its id, label and version, and the protocol version it speaks |
| `plugin.js`, `plugin.css` | its frontend |
| `mark-roles.json` | what its page marks mean, if it has any |

The folder's name is the plugin's id: lowercase letters, digits and `-`.

### How Trame runs it

Trame starts the program and stops it on exit. The program reads and writes Trame's pages and
settings through a socket Trame opens for it.

| When the plugin | Trame |
|---|---|
| crashes | restarts it. After 3 crashes in a row, each within 10 s of starting, it refuses requests and tries again after a growing delay, 30 s at most |
| does not answer within 10 s of starting | stops it, refuses requests and tries again |
| holds the database without a call for 10 s, or for 30 s in total | ends that database session and undoes its unfinished transaction |
| does not stop within 5 s of being asked | ends it, with every program it started |

A plugin is a program running as you: it can read your files and use the network. Install only
plugins you trust.

### Troubleshooting

Settings → Plugins shows the reason when a plugin does not run. The plugin writes its own errors to
Trame's log: `~/.local/state/trame-desktop-trame.log` for the Linux desktop app, the terminal for a
Trame started from one.

| Message | Cause | Fix |
|---|---|---|
| `needs a newer Trame` | the plugin speaks a newer protocol version | update Trame |
| `built for an older Trame: update the plugin` | the plugin speaks an older protocol version | update the plugin |
| `id already taken by a built-in plugin` | your Trame has this plugin built in, and that copy is the one running | take it out of `plugins.json` and rebuild Trame once |
| `keeps stopping: …` | the program crashes at start | read the plugin's last lines in Trame's log |
| `did not answer within 10s` | the program started and hangs | read the plugin's last lines in Trame's log |
| `cannot start: …` | the program is missing, not executable, or built for another system | run `just plugin-install` again on this machine |

## Built into Trame

There are two ways to get a build. Both take plain `owner/repo` links, or `owner/repo/name` for one
plugin of a plugins repo such as `Andarius/trame-plugins`.

| | Your own build (GitHub) | Local build (`tramecli plugins`) |
|---|---|---|
| You need | a GitHub account | git, Node.js 22.18+, npm, Rust and the native build libraries |
| Updates | automatic, from your repo's releases | "Update now" rebuilds it (AppImage) |
| Platforms | Linux AppImage and `.deb`, macOS dmg | the machine you build on |

Only native plugins (a `src/mod.rs`) can be built in. Each plugin is fetched at a release tag,
never a branch, and declares the Trame versions it works with (`TRAME` in its `version.ts`). A
build stops when a plugin's range excludes the Trame being built; pin an older plugin tag
(`owner/repo@v1.2.0`) or wait for the plugin's next release.

### Your own build

Create a repository with two files. `plugins.json` lists the plugins, each as `owner/repo`
(its latest release), `owner/repo/name` (a plugin of a plugins repo, its latest `<name>-vX.Y.Z`
release) or either with `@tag` (pinned):

```json
{ "plugins": ["Andarius/trame-plugins/notebook-cells", "someone/trame-other@v1.2.0"] }
```

`.github/workflows/trame.yml` calls Trame's reusable workflow every night:

```yaml
name: Trame
on:
  schedule: [{ cron: "0 4 * * *" }]
  workflow_dispatch:
concurrency: trame-compose
jobs:
  build:
    uses: Andarius/trame/.github/workflows/compose.yml@master
    permissions:
      contents: write
    # with:
    #   macos: false
    # secrets:
    #   plugins-token: ${{ secrets.PLUGINS_TOKEN }}   # to read private plugin repos
```

Run it once from the Actions tab. It builds Trame's latest release with the plugins and
publishes a release in your repository, tagged `v<trame version>-<n>`. Install the AppImage,
`.deb` or dmg from that release. Every later run rebuilds only when Trame or a plugin cut a new
release, and your installed app updates itself from your repository's releases, the same way
the official build does.

Plugin code runs during the build with a read-only token; only the final job, which uploads
the release, can write to your repository.

A build with a private plugin must live in a private repository, since its releases carry the
plugin. The installed app then needs a GitHub token to see and download them: a fine-grained
token with read access to that repository's contents. Put it in `~/.local/share/trame/settings.json`
as `"updateToken": "<YOUR_TOKEN>"`, or set `TRAME_UPDATE_TOKEN`. The app sends it only to the
GitHub API, and Settings never returns it.

### Local build

```bash
tramecli plugins add Andarius/trame-plugins/notebook-cells   # adds it to the list and builds
tramecli plugins build                               # rebuild later, e.g. after an upgrade
```

The build clones Trame at your `tramecli` version into `~/.cache/trame/build` and prints the
path of the AppImage (`--deb` for a package, a dmg on macOS). Install it in place of your
current Trame. The AppImage then updates by rebuilding itself: when Trame or an unpinned plugin
has a new release, Trame offers the update, and "Update now" runs
`tramecli plugins build --latest --install=<the AppImage>` (a few minutes, same toolchain;
log in `~/.local/share/trame/plugins-build.log`). Restart to run it. Other formats: rerun
`tramecli plugins build` yourself.

A private plugin repo builds with your `gh` login (`gh auth token`) when `GITHUB_TOKEN` is unset.

On Ubuntu, the native build needs:

```bash
sudo apt-get install -y libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev \
  libxdo-dev libssl-dev
```

Writing a plugin: see the `trame-plugin` agent skill (`tramecli setup --claude`).
