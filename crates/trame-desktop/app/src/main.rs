#![allow(
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "CLI output is the product; stderr is the app log"
)]

mod backend;

fn main() -> anyhow::Result<()> {
    trame_local::pin_exe();
    if let Some(result) = trame_local::pty::helper_args() {
        return result;
    }
    trame_local::tune_allocator();
    if let Some(result) = trame_local::pg::supervisor_args() {
        return result;
    }
    if std::env::args().any(|arg| arg == "--self-test") {
        trame_desktop_shell::self_test().map_err(anyhow::Error::msg)?;
        println!("Hermes reconciler and timer self-test passed");
        return Ok(());
    }
    let initial = std::env::args()
        .nth(1)
        .map(|arg| trame_desktop_shell::link(&arg).map(str::to_owned))
        .transpose()?;
    let (mut config, main) = backend::Backend::configuration()?;
    if let Some(url) = &initial
        && trame_desktop_shell::forward(&main, url)?
    {
        return Ok(());
    }
    // POST /api/open (`tramecli open`, a run's "open in Trame") shows its view in the window
    let (open, opened) = tokio::sync::mpsc::unbounded_channel();
    config.open = Some(open);
    let mut backend = backend::Backend::start(config, main.clone())?;
    let termination = backend.termination()?;
    let shell = trame_desktop_shell::Backend {
        runtime: &backend.runtime,
        main: &main,
        base: &backend.base,
        root: &backend.root,
        preferences: backend.preferences.clone(),
    };
    trame_desktop_shell::run(&shell, initial, opened, termination)?;
    backend.shutdown()
}
