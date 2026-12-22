//! The folders of this machine another one may start an agent in.

use crate::{agent::sandbox, repos, settings, sync::Sync};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
};

const REFUSED: &str = "agents can't be started in that folder from another machine: use a checkout of a \
     project's repo, or allow its parent folder in Settings › Agents › Remote on that machine";
// how deep below an allowed folder repos are looked for: ~/Projects/<group>/<repo>
const DEPTH: usize = 3;
const MAX_LISTED: usize = 200;

/// Where a start may happen: the listed repos' checkouts, their worktrees, and `remoteAllowedRoots`.
pub(super) struct Places {
    checkouts: Vec<PathBuf>,
    roots: Vec<PathBuf>,
    home: PathBuf,
    data: PathBuf,
}

impl Places {
    pub(super) async fn read(sync: &Sync) -> Result<Self, String> {
        let home = sandbox::host_home().ok_or("HOME is not set on that machine")?;
        let rows = sync
            .db(|db| {
                db.query(
                    "select distinct c.path from repo_checkouts c
                       join project_repos r on r.id = c.repo_id and not r.deleted",
                    &[],
                )
            })
            .await
            .map_err(|e| format!("could not read that machine's repos: {e:#}"))?;
        let roots = &settings::read(&sync.settings)["remoteAllowedRoots"];
        Ok(Self::new(
            rows.iter().filter_map(|r| r["path"].as_str()),
            roots
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str),
            home,
            sync.root.clone(),
        ))
    }

    fn new<'a>(
        checkouts: impl Iterator<Item = &'a str>,
        roots: impl Iterator<Item = &'a str>,
        home: PathBuf,
        data: PathBuf,
    ) -> Self {
        let mut places = Self {
            checkouts: Vec::new(),
            roots: Vec::new(),
            home,
            data,
        };
        places.checkouts = checkouts
            .filter_map(|p| places.real(Path::new(p)))
            .collect();
        places.roots = roots
            .filter_map(|p| places.real(&settings::expand(p)))
            .collect();
        places
    }

    /// The real path of a project folder: never the home itself, a hidden folder, or Trame's data.
    fn real(&self, path: &Path) -> Option<PathBuf> {
        let real = path.canonicalize().ok().filter(|p| p.is_dir())?;
        sandbox::chosen(&self.data, &real, &self.home).ok()
    }

    /// The real path of `cwd` when an agent may start there.
    pub(super) fn vet(&self, cwd: &str) -> Result<PathBuf, String> {
        let real = Some(Path::new(cwd))
            .filter(|p| p.is_absolute())
            .and_then(|p| self.real(p))
            .ok_or(REFUSED)?;
        let allowed = self.roots.iter().any(|r| real.starts_with(r))
            || self
                .checkouts
                .iter()
                .any(|c| real.starts_with(c) || worktrees(c).iter().any(|w| real.starts_with(w)));
        allowed.then_some(real).ok_or_else(|| REFUSED.to_owned())
    }

    fn repos(&self) -> BTreeSet<PathBuf> {
        let mut repos: BTreeSet<PathBuf> = self.checkouts.iter().cloned().collect();
        for root in &self.roots {
            find(root, DEPTH, &mut repos);
        }
        repos
    }

    /// The main checkout of the repo whose remote is `remote`.
    pub(super) fn checkout(&self, remote: &str) -> Option<PathBuf> {
        self.repos()
            .iter()
            .filter_map(|r| repos::identity(&r.to_string_lossy()))
            .find(|i| i.remote == remote)
            .and_then(|i| self.real(Path::new(&i.checkout)))
    }

    /// Every repo an agent may start in, each followed by its worktrees.
    pub(super) fn list(&self) -> Vec<Value> {
        let mut out = Vec::new();
        for repo in self.repos() {
            let remote = repos::identity(&repo.to_string_lossy()).map(|i| i.remote);
            out.push(json!({"path":repo,"remote":remote}));
            let trees = worktrees(&repo);
            out.extend(
                trees
                    .iter()
                    .filter_map(|w| self.real(w))
                    .map(|w| json!({"path":w,"remote":remote,"main":repo})),
            );
        }
        out.truncate(MAX_LISTED);
        out
    }
}

/// The main checkouts at or below `dir`; a repo's own folders are not searched.
fn find(dir: &Path, depth: usize, out: &mut BTreeSet<PathBuf>) {
    if dir.join(".git").is_dir() {
        out.insert(dir.to_owned());
        return;
    }
    if depth == 0 || out.len() >= MAX_LISTED {
        return;
    }
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let hidden = entry.file_name().to_string_lossy().starts_with('.');
        // a link is not followed: it could lead out of the allowed folder
        if !hidden && entry.file_type().is_ok_and(|t| t.is_dir()) {
            find(&entry.path(), depth - 1, out);
        }
    }
}

/// The worktrees of the main checkout `repo`, as real paths. Git keeps the entry of a deleted one, whose
/// folder may be something else by now: it must still point back at its entry.
fn worktrees(repo: &Path) -> Vec<PathBuf> {
    let tree = |entry: PathBuf| {
        let gitdir = std::fs::read_to_string(entry.join("gitdir")).ok()?;
        // relative to the entry with `worktree.useRelativePaths`
        let file = entry.join(gitdir.trim());
        let dir = file.parent()?.canonicalize().ok()?;
        let back = std::fs::read_to_string(dir.join(".git")).ok()?;
        let back = dir.join(back.strip_prefix("gitdir:")?.trim());
        (back.canonicalize().ok()? == entry.canonicalize().ok()?).then_some(dir)
    };
    std::fs::read_dir(repo.join(".git/worktrees"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| tree(e.path()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(dir: &Path, args: &[&str]) {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "{args:?}: {out:?}");
    }

    #[test]
    fn a_start_stays_in_known_repos_and_allowed_folders() {
        let tmp = std::env::temp_dir().join(format!("trame-places-{}", uuid::Uuid::new_v4()));
        for dir in [
            "home/work/app",
            "home/code/lib/src",
            "home/other",
            "home/.ssh",
            "home/data",
            "out",
        ] {
            std::fs::create_dir_all(tmp.join(dir)).unwrap();
        }
        let tmp = tmp.canonicalize().unwrap();
        let home = tmp.join("home");
        let (app, lib) = (home.join("work/app"), home.join("code/lib"));
        for repo in [&app, &lib] {
            git(repo, &["init", "-q"]);
            git(repo, &["commit", "-q", "--allow-empty", "-m", "first"]);
        }
        git(&app, &["worktree", "add", "-q", "../app-fix"]);
        // deleted by hand, and its folder reused
        git(&app, &["worktree", "add", "-q", "../app-old"]);
        std::fs::remove_dir_all(home.join("work/app-old")).unwrap();
        std::fs::create_dir(home.join("work/app-old")).unwrap();
        std::os::unix::fs::symlink(home.join(".ssh"), home.join("code/keys")).unwrap();
        let s = |p: &Path| p.to_string_lossy().into_owned();
        let (known, root) = (s(&app), s(&home.join("code")));
        // the home, a hidden folder and a folder outside it are never allowed roots
        let roots = [
            root.clone(),
            s(&home),
            s(&home.join(".ssh")),
            s(&tmp.join("out")),
        ];
        let places = Places::new(
            [known.as_str()].into_iter(),
            roots.iter().map(String::as_str),
            home.clone(),
            home.join("data"),
        );
        for (cwd, ok) in [
            ("home/work/app", true),
            ("home/work/app-fix", true),
            ("home/code/lib/src", true),
            ("home/code", true),
            ("home/work", false),
            ("home/work/app-old", false),
            ("home/other", false),
            ("home/work/app/../../other", false),
            ("home", false),
            ("home/.ssh", false),
            ("home/code/keys", false),
            ("home/data", false),
            ("out", false),
            ("home/missing", false),
        ] {
            assert_eq!(places.vet(&s(&tmp.join(cwd))).is_ok(), ok, "{cwd}");
        }
        assert!(places.vet("work/app").is_err());
        let listed: Vec<_> = places
            .list()
            .iter()
            .map(|f| {
                (
                    f["path"].as_str().unwrap().to_owned(),
                    f["main"].is_string(),
                )
            })
            .collect();
        assert_eq!(
            listed,
            [
                (s(&lib), false),
                (s(&app), false),
                (s(&home.join("work/app-fix")), true),
            ]
        );
        std::fs::remove_dir_all(&tmp).unwrap();
    }
}
