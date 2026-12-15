use std::{env, fmt::Write as _, fs, path::PathBuf};

// Embeds docs-site's release notes for the app's "What's new"; none when building outside the repo.
fn main() {
    let dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap())
        .join("../../docs-site/src/content/docs/releases");
    println!("cargo:rerun-if-changed={}", dir.display());
    let mut notes: Vec<(String, PathBuf)> = fs::read_dir(&dir)
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let path = entry.ok()?.path();
            let name = path.file_name()?.to_str()?;
            let version = name.strip_prefix("release-v")?.strip_suffix(".md")?;
            Some((version.to_owned(), path))
        })
        .collect();
    notes.sort();
    let mut out = String::from("pub(crate) static RELEASES: &[(&str, &str)] = &[\n");
    for (version, path) in notes {
        println!("cargo:rerun-if-changed={}", path.display());
        writeln!(
            out,
            "    ({version:?}, include_str!({:?})),",
            path.canonicalize().unwrap().to_str().unwrap()
        )
        .unwrap();
    }
    out.push_str("];\n");
    fs::write(
        PathBuf::from(env::var("OUT_DIR").unwrap()).join("releases.rs"),
        out,
    )
    .unwrap();
}
