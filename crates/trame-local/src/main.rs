#![allow(
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "CLI output is the product; stderr is the app log"
)]

fn main() -> anyhow::Result<()> {
    if let Some(result) = trame_local::pty::helper_args() {
        return result;
    }
    trame_local::tune_allocator();
    if let Some(result) = trame_local::pg::supervisor_args() {
        return result;
    }
    let mut config = trame_local::Config::from_env()?;
    if trame_local::isolated_mode() {
        config.root = trame_local::scratch_root(&config.root)?;
    }
    tokio::runtime::Runtime::new()?.block_on(async move {
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        let (stop_tx, stop_rx) = tokio::sync::oneshot::channel();
        let mut task = tokio::spawn(trame_local::run(config, ready_tx, stop_rx));
        if ready_rx.await.is_err(){task.await??;anyhow::bail!("backend stopped before readiness");}
        println!("Rust front door ready");
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::select! { result = &mut task => { result??; return Ok(()); }, _ = tokio::signal::ctrl_c() => {}, _ = term.recv() => {} }
        let _ = stop_tx.send(());
        task.await??;
        Ok::<_, anyhow::Error>(())
    })
}
