//! The git half of a move: a checkout's unpushed and uncommitted work as one bundle, and back into a worktree.

use std::{
    ffi::OsStr,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Mutex, PoisonError},
};

/// The most a move carries besides the conversation.
pub(super) const MAX_WORK: u64 = 50 << 20;
const REF: &str = "refs/trame/move";
// a new branch or folder name taken there gets -2, -3…
const TRIES: u32 = 100;

type Result<T> = std::result::Result<T, String>;

/// Runs git in `dir` without its hooks, as Trame: nothing here is a commit of the user's.
fn git<S: AsRef<OsStr>>(dir: &Path, args: &[S], index: Option<&Path>) -> Result<Vec<u8>> {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(dir)
        .args(["-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0"])
        .args(["-c", "user.name=Trame", "-c", "user.email=trame@localhost"])
        .args(args)
        .env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null());
    if let Some(index) = index {
        cmd.env("GIT_INDEX_FILE", index);
    }
    let out = cmd
        .output()
        .map_err(|e| format!("git could not run: {e}"))?;
    if out.status.success() {
        return Ok(out.stdout);
    }
    let said = String::from_utf8_lossy(&out.stderr);
    let said = said.trim();
    Err(format!(
        "git {} failed: {}",
        args[0].as_ref().to_string_lossy(),
        said.lines().last().unwrap_or("no reason given")
    ))
}

fn text<S: AsRef<OsStr>>(dir: &Path, args: &[S]) -> Result<String> {
    git(dir, args, None).map(|out| String::from_utf8_lossy(&out).trim().to_owned())
}

/// What a checkout holds that its remote doesn't.
#[derive(Debug)]
pub(super) struct Survey {
    pub(super) top: PathBuf,
    /// where the agent works below `top`
    pub(super) sub: PathBuf,
    pub(super) branch: Option<String>,
    pub(super) commits: u64,
    pub(super) changed: usize,
    pub(super) added: usize,
}

/// Looks at the checkout around `cwd`; refuses one in the middle of a merge or with too much to carry.
pub(super) fn survey(cwd: &Path) -> Result<Survey> {
    let top = text(cwd, &["rev-parse", "--show-toplevel"])
        .map_err(|_| "this folder isn't a git checkout, so its work can't travel".to_owned())?;
    let top = PathBuf::from(top);
    let real = cwd.canonicalize().map_err(|e| e.to_string())?;
    let sub = real.strip_prefix(&top).unwrap_or(Path::new("")).to_owned();
    text(&top, &["rev-parse", "--verify", "-q", "HEAD^{commit}"])
        .map_err(|_| "this repo has no commit yet".to_owned())?;
    for (name, what) in [
        ("MERGE_HEAD", "merge"),
        ("CHERRY_PICK_HEAD", "cherry-pick"),
        ("REVERT_HEAD", "revert"),
        ("rebase-merge", "rebase"),
        ("rebase-apply", "rebase"),
    ] {
        let path = text(&top, &["rev-parse", "--git-path", name])?;
        if top.join(path).exists() {
            return Err(format!(
                "a {what} is in progress in this folder: finish it first"
            ));
        }
    }
    let status = git(
        &top,
        &[
            "status",
            "--porcelain=v1",
            "-z",
            "--no-renames",
            "--untracked-files=all",
        ],
        None,
    )?;
    let (mut changed, mut added, mut files) = (0, 0, Vec::new());
    for entry in status.split(|b| *b == 0).filter(|e| e.len() > 3) {
        if entry.starts_with(b"??") {
            added += 1;
        } else {
            changed += 1;
        }
        let name = String::from_utf8_lossy(&entry[3..]).into_owned();
        let size = std::fs::symlink_metadata(top.join(&name)).map_or(0, |m| m.len());
        files.push((size, name));
    }
    if files.iter().map(|f| f.0).sum::<u64>() > MAX_WORK {
        return Err(too_big(files));
    }
    let commits = text(&top, &["rev-list", "--count", "HEAD", "--not", "--remotes"])?;
    Ok(Survey {
        branch: text(&top, &["symbolic-ref", "-q", "--short", "HEAD"]).ok(),
        commits: commits.parse().unwrap_or(0),
        top,
        sub,
        changed,
        added,
    })
}

fn too_big(mut files: Vec<(u64, String)>) -> String {
    files.sort_by(|a, b| b.cmp(a));
    let largest: Vec<String> = files
        .iter()
        .take(3)
        .map(|(size, name)| format!("{name} ({} MB)", size.div_ceil(1 << 20)))
        .collect();
    format!(
        "the uncommitted files are over {} MB: ignore or remove the largest first: {}",
        MAX_WORK >> 20,
        largest.join(", ")
    )
}

/// The commits a repo already has at its branches and remote branches, newest first.
pub(super) fn tips(repo: &Path) -> Vec<String> {
    let refs = [
        "for-each-ref",
        "--sort=-committerdate",
        "--count=200",
        "--format=%(objectname)",
        "refs/heads",
        "refs/remotes",
    ];
    let mut tips: Vec<String> = text(repo, &refs)
        .unwrap_or_default()
        .lines()
        .map(str::to_owned)
        .collect();
    tips.dedup();
    tips
}

fn is_commit(id: &str) -> bool {
    matches!(id.len(), 40 | 64) && id.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Bundles HEAD and everything uncommitted as a throwaway commit on top, leaving out what `have` reaches.
/// The checkout, its index, stashes and branches stay as they were.
pub(super) fn pack(top: &Path, have: &[&str], tmp: &Path) -> Result<Vec<u8>> {
    let index = tmp.join("index");
    let current = top.join(text(top, &["rev-parse", "--git-path", "index"])?);
    if current.exists() {
        std::fs::copy(&current, &index).map_err(|e| format!("could not read the index: {e}"))?;
    }
    let tree = || {
        let id = git(top, &["write-tree"], Some(&index))?;
        Ok::<_, String>(String::from_utf8_lossy(&id).trim().to_owned())
    };
    // the index as a second parent, as a stash keeps it: what was staged stays staged
    let staged = tree()?;
    let staged = text(top, &["commit-tree", &staged, "-p", "HEAD", "-m", "staged"])?;
    git(top, &["add", "-A"], Some(&index))?;
    let all = tree()?;
    let commit = text(
        top,
        &[
            "commit-tree",
            &all,
            "-p",
            "HEAD",
            "-p",
            &staged,
            "-m",
            "work in progress",
        ],
    )?;
    let known: Vec<&str> = have
        .iter()
        .copied()
        .filter(|id| {
            is_commit(id) && text(top, &["cat-file", "-e", &format!("{id}^{{commit}}")]).is_ok()
        })
        .collect();
    let name = format!("{REF}/{}", uuid::Uuid::new_v4().simple());
    let bundle = tmp.join("work.bundle");
    let path = bundle.to_string_lossy();
    text(top, &["update-ref", &name, &commit])?;
    let mut args = vec!["bundle", "create", "-q", &path, &name, "--not"];
    args.extend(known);
    let made = git(top, &args, None);
    let _ = text(top, &["update-ref", "-d", &name]);
    made?;
    let bytes = std::fs::read(&bundle).map_err(|e| format!("could not read the bundle: {e}"))?;
    if bytes.len() as u64 > MAX_WORK {
        return Err(format!(
            "the work that machine doesn't have yet is {} MB, over the {} MB a move carries: push or fetch the branch there first",
            bytes.len() >> 20,
            MAX_WORK >> 20
        ));
    }
    Ok(bytes)
}

/// A worktree made for a moved run; `discard` takes it and its branch away again.
#[derive(Debug)]
pub(super) struct Unpacked {
    pub(super) path: PathBuf,
    pub(super) branch: String,
    repo: PathBuf,
}

impl Unpacked {
    pub(super) fn discard(&self) {
        let path = self.path.to_string_lossy();
        let _ = text(&self.repo, &["worktree", "remove", "--force", &path]);
        let _ = text(&self.repo, &["branch", "-D", &self.branch]);
    }
}

/// Puts a bundle of `pack` in a new worktree beside `repo`: same commits, and the rest uncommitted again.
pub(super) fn unpack(
    repo: &Path,
    bundle: &[u8],
    branch: Option<&str>,
    tmp: &Path,
) -> Result<Unpacked> {
    let file = tmp.join("work.bundle");
    std::fs::write(&file, bundle).map_err(|e| format!("could not write the bundle: {e}"))?;
    let file = file.to_string_lossy();
    let heads = text(repo, &["bundle", "list-heads", &file])?;
    let name = heads
        .split_whitespace()
        .nth(1)
        .filter(|n| n.starts_with(REF) && heads.lines().count() == 1)
        .ok_or("the package holds no work of a move")?;
    let local = format!("{REF}/{}", uuid::Uuid::new_v4().simple());
    let fetched = text(
        repo,
        &[
            "fetch",
            "-q",
            "--no-tags",
            "--no-write-fetch-head",
            &file,
            &format!("{name}:{local}"),
        ],
    );
    let made = fetched.and_then(|_| worktree(repo, &local, branch.unwrap_or("continued")));
    let _ = text(repo, &["update-ref", "-d", &local]);
    made
}

/// One worktree is made at a time: two of one repo must not settle on the same names.
static MAKING: Mutex<()> = Mutex::new(());

/// A new worktree beside `repo`, on a new branch named after `branch`, at the commit `at`.
fn add(repo: &Path, branch: &str, at: &str) -> Result<Unpacked> {
    text(repo, &["check-ref-format", "--branch", branch])
        .map_err(|_| format!("{branch} is not a valid branch name"))?;
    let _making = MAKING.lock().unwrap_or_else(PoisonError::into_inner);
    let (branch, path) = free(repo, branch)?;
    let shown = path.to_string_lossy();
    text(
        repo,
        &[
            "worktree",
            "add",
            "-q",
            "--no-track",
            "-b",
            &branch,
            &shown,
            at,
        ],
    )?;
    Ok(Unpacked {
        path,
        branch,
        repo: repo.to_owned(),
    })
}

/// A worktree for an agent started in `cwd`, at the commit checked out there; and `cwd`'s place in it.
pub(super) fn fresh(cwd: &Path, branch: &str) -> Result<(Unpacked, PathBuf)> {
    let line = |args: &[&str]| text(cwd, args).map(|t| t.trim().to_owned());
    let top = line(&["rev-parse", "--show-toplevel"])
        .map_err(|_| "that folder is not in a git repo: its agents can only share it".to_owned())?;
    let head = line(&["rev-parse", "--verify", "-q", "HEAD"])
        .map_err(|_| "that repo has no commit yet: its agents can only share it".to_owned())?;
    let common = line(&["rev-parse", "--path-format=absolute", "--git-common-dir"])?;
    // beside the main checkout, also when `cwd` is in one of its worktrees
    let main = Path::new(&common)
        .parent()
        .filter(|_| common.ends_with("/.git"))
        .unwrap_or(Path::new(&top));
    let made = add(main, branch, &head)?;
    // the folder may be a link in that commit: never out of the worktree
    let real = made
        .path
        .canonicalize()
        .unwrap_or_else(|_| made.path.clone());
    let at = cwd
        .strip_prefix(&top)
        .ok()
        .and_then(|sub| real.join(sub).canonicalize().ok())
        .filter(|at| at.is_dir() && at.starts_with(&real))
        .unwrap_or(real);
    Ok((made, at))
}

fn worktree(repo: &Path, work: &str, branch: &str) -> Result<Unpacked> {
    let made = add(repo, branch, &format!("{work}^"))?;
    let path = &made.path;
    // the files of the work commit, then the index it left with: all of it is uncommitted again
    let filled = text(path, &["read-tree", "-u", "-m", "HEAD", work])
        .and_then(|_| text(path, &["read-tree", &format!("{work}^2")]));
    if let Err(e) = filled {
        made.discard();
        return Err(e);
    }
    let _ = text(path, &["update-index", "-q", "--refresh"]);
    Ok(made)
}

/// The first of `branch`, `branch-2`… free as a branch, with a folder of that name beside the repo.
fn free(repo: &Path, branch: &str) -> Result<(String, PathBuf)> {
    let parent = repo.parent().ok_or("the checkout has no parent folder")?;
    let base = repo.file_name().unwrap_or_default().to_string_lossy();
    for n in 1..=TRIES {
        let name = if n == 1 {
            branch.to_owned()
        } else {
            format!("{branch}-{n}")
        };
        let slug = name.replace(
            |c: char| !c.is_ascii_alphanumeric() && c != '.' && c != '_',
            "-",
        );
        let path = parent.join(format!("{base}-{slug}"));
        let taken = text(
            repo,
            &["show-ref", "--verify", "-q", &format!("refs/heads/{name}")],
        )
        .is_ok();
        if !taken && std::fs::symlink_metadata(&path).is_err() {
            return Ok((name, path));
        }
    }
    Err(format!(
        "too many worktrees are named after {branch} there already"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{collections::BTreeMap, fs, os::unix::fs::PermissionsExt as _};

    fn run(dir: &Path, args: &[&str]) -> String {
        text(dir, args).unwrap_or_else(|e| panic!("{args:?}: {e}"))
    }

    /// Every file but git's own: its bytes or link target, and whether it can be run.
    fn files(dir: &Path, base: &Path, out: &mut BTreeMap<PathBuf, (Vec<u8>, bool)>) {
        for entry in fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            let kind = entry.file_type().unwrap();
            if entry.file_name() == ".git" {
            } else if kind.is_dir() {
                files(&path, base, out);
            } else {
                let bytes = if kind.is_symlink() {
                    fs::read_link(&path)
                        .unwrap()
                        .into_os_string()
                        .into_encoded_bytes()
                } else {
                    fs::read(&path).unwrap()
                };
                let runs =
                    kind.is_file() && path.metadata().unwrap().permissions().mode() & 0o100 != 0;
                out.insert(path.strip_prefix(base).unwrap().to_owned(), (bytes, runs));
            }
        }
    }

    struct Repos {
        tmp: PathBuf,
        here: PathBuf,
        there: PathBuf,
    }

    impl Drop for Repos {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.tmp);
        }
    }

    /// Two clones of one remote, and a temp folder for each end of the move.
    fn repos() -> Repos {
        let tmp = std::env::temp_dir().join(format!("trame-move-{}", uuid::Uuid::new_v4()));
        for dir in ["seed", "a", "b"] {
            fs::create_dir_all(tmp.join(dir)).unwrap();
        }
        let tmp = tmp.canonicalize().unwrap();
        let seed = tmp.join("seed");
        run(&seed, &["init", "-q", "-b", "main"]);
        for (name, body) in [
            ("kept", "1\n"),
            ("staged", "1\n"),
            ("gone", "1\n"),
            ("half", "1\n"),
            (".gitignore", ".env\n"),
        ] {
            fs::write(seed.join(name), body).unwrap();
        }
        run(&seed, &["add", "-A"]);
        run(&seed, &["commit", "-q", "-m", "first"]);
        for clone in ["here", "there"] {
            run(&tmp, &["clone", "-q", "seed", clone]);
        }
        Repos {
            here: tmp.join("here"),
            there: tmp.join("there"),
            tmp,
        }
    }

    #[test]
    fn a_move_carries_unpushed_and_uncommitted_work_and_changes_nothing_here() {
        let r = repos();
        let here = &r.here;
        run(here, &["switch", "-q", "-c", "feat/x"]);
        fs::write(here.join("kept"), "2\n").unwrap();
        run(here, &["commit", "-q", "-am", "unpushed"]);
        fs::write(here.join("kept"), "3\n").unwrap();
        fs::write(here.join("staged"), "2\n").unwrap();
        fs::write(here.join("half"), "staged\n").unwrap();
        run(here, &["add", "staged", "half"]);
        // staged one way, and back as it was in the folder: only the index knows
        fs::write(here.join("half"), "1\n").unwrap();
        fs::remove_file(here.join("gone")).unwrap();
        fs::write(here.join(".env"), "SECRET=1\n").unwrap();
        fs::create_dir_all(here.join("sub/sp ace")).unwrap();
        fs::write(here.join("sub/sp ace/é.bin"), [0, 159, 146, 150]).unwrap();
        fs::write(here.join("run.sh"), "#!/bin/sh\n").unwrap();
        fs::set_permissions(here.join("run.sh"), fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink("kept", here.join("link")).unwrap();
        let state = || {
            ["status --porcelain=v2", "for-each-ref", "stash list"]
                .map(|args| run(here, &args.split(' ').collect::<Vec<_>>()))
        };
        let before = state();

        let found = survey(&here.join("sub")).unwrap();
        assert_eq!((found.commits, found.changed, found.added), (1, 4, 3));
        assert_eq!(
            (found.branch.as_deref(), found.sub.as_path()),
            (Some("feat/x"), Path::new("sub"))
        );
        let have = tips(&r.there);
        let have: Vec<&str> = have
            .iter()
            .map(String::as_str)
            .chain(["--all", "0"])
            .collect();
        let bundle = pack(&found.top, &have, &r.tmp.join("a")).unwrap();
        assert_eq!(state(), before);

        let first = unpack(&r.there, &bundle, Some("feat/x"), &r.tmp.join("b")).unwrap();
        assert_eq!(
            (first.branch.as_str(), &first.path),
            ("feat/x", &r.tmp.join("there-feat-x"))
        );
        assert_eq!(
            run(&first.path, &["rev-parse", "HEAD"]),
            run(here, &["rev-parse", "HEAD"])
        );
        let (mut want, mut got) = (BTreeMap::new(), BTreeMap::new());
        files(here, here, &mut want);
        files(&first.path, &first.path, &mut got);
        // ignored files stay home
        want.remove(Path::new(".env")).unwrap();
        assert_eq!(got, want);
        let status = |dir| run(dir, &["status", "--porcelain=v2", "--untracked-files=all"]);
        assert_eq!(status(&first.path), status(here));
        assert_eq!(run(&r.there, &["for-each-ref", REF]), "");

        // the same move again gets names of its own, and leaves nothing once discarded
        let again = unpack(&r.there, &bundle, Some("feat/x"), &r.tmp.join("b")).unwrap();
        assert_eq!(again.branch, "feat/x-2");
        again.discard();
        assert!(!again.path.exists() && !run(&r.there, &["branch"]).contains("feat/x-2"));
    }

    #[test]
    fn what_cannot_travel_is_refused_with_a_reason() {
        let r = repos();
        let here = &r.here;
        let refused = |words: &str| {
            let error = survey(here).unwrap_err();
            assert!(error.contains(words), "{error}");
        };
        assert!(survey(&r.tmp).unwrap_err().contains("isn't a git checkout"));
        // a sparse file: over the cap without writing it
        let big = fs::File::create(here.join("big.iso")).unwrap();
        big.set_len(MAX_WORK + 1).unwrap();
        refused("big.iso (51 MB)");
        fs::remove_file(here.join("big.iso")).unwrap();
        fs::write(here.join(".git/MERGE_HEAD"), "").unwrap();
        refused("a merge is in progress");
        // a bundle the other clone can't build on, and one that isn't a move's
        fs::remove_file(here.join(".git/MERGE_HEAD")).unwrap();
        fs::write(here.join("kept"), "2\n").unwrap();
        run(here, &["commit", "-q", "-am", "unpushed"]);
        let tip = run(here, &["rev-parse", "HEAD"]);
        let bundle = pack(here, &[&tip], &r.tmp.join("a")).unwrap();
        for bytes in [bundle.as_slice(), b"nonsense"] {
            assert!(unpack(&r.there, bytes, None, &r.tmp.join("b")).is_err());
        }
        assert_eq!(run(&r.there, &["worktree", "list"]).lines().count(), 1);
    }

    #[test]
    fn an_agent_gets_a_worktree_of_its_own_in_the_same_subfolder() {
        let r = repos();
        let here = &r.here;
        fs::create_dir(here.join("api")).unwrap();
        fs::write(here.join("api/main"), "1\n").unwrap();
        run(here, &["add", "api"]);
        run(here, &["commit", "-q", "-m", "api"]);
        fs::write(here.join("kept"), "changed\n").unwrap();
        let (first, at) = fresh(&here.join("api"), "agents/fix").unwrap();
        // named apart, beside the main checkout even when asked from a worktree
        let (second, whole) = fresh(&first.path, "agents/fix").unwrap();
        assert_eq!(at, first.path.join("api"));
        assert_eq!(whole.as_os_str(), second.path.as_os_str());
        // `api` is a folder here, and a link out of the repo in the commit
        fs::remove_dir_all(here.join("api")).unwrap();
        std::os::unix::fs::symlink(&r.tmp, here.join("api")).unwrap();
        run(here, &["add", "-A"]);
        run(here, &["commit", "-q", "-m", "link"]);
        fs::remove_file(here.join("api")).unwrap();
        fs::create_dir(here.join("api")).unwrap();
        let (third, inside) = fresh(&here.join("api"), "agents/fix").unwrap();
        assert_eq!(inside, third.path);
        assert_eq!(
            [&first.branch, &second.branch],
            ["agents/fix", "agents/fix-2"]
        );
        assert_eq!(first.path.parent(), here.parent());
        assert_eq!(second.path.parent(), here.parent());
        assert_eq!(
            fs::read_to_string(first.path.join("kept")).unwrap(),
            "1\n",
            "the folder's own changes stay there"
        );
        second.discard();
        assert!(!second.path.exists());
        assert!(fresh(&r.tmp, "agents/fix").is_err());
        assert!(fresh(here, "--detach").is_err());
    }
}
