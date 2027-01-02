mod acl;
mod api;
mod auth;
mod bots;
mod comment_links;
mod handoffs;
mod links;
mod realtime;
mod streams;
mod sync;
#[cfg(test)]
mod testing;
mod tls;
mod usage;
mod validate;
mod webhooks;

use anyhow::{Result, bail};
use postgres::{Client, Config, NoTls};
use std::{
    env,
    io::{self, Write as _},
    path::PathBuf,
};

/// Creates the hub-only tables; idempotent, run on every start.
fn ensure_schema(client: &mut Client) -> Result<()> {
    auth::ensure_schema(client)?;
    bots::ensure_schema(client)?;
    trame_local::artifact_links::ensure_schema(client)?;
    usage::ensure_schema(client)?;
    comment_links::ensure_schema(client)?;
    webhooks::ensure_schema(client)
}

// TRACKER_LINK_WEB_DIR, else `link-web` beside the binary
fn link_dir() -> Result<PathBuf> {
    if let Some(dir) = env::var_os("TRACKER_LINK_WEB_DIR").filter(|d| !d.is_empty()) {
        return Ok(dir.into());
    }
    let exe = env::current_exe()?;
    Ok(exe.with_file_name("link-web"))
}

#[expect(clippy::print_stderr, reason = "stderr is the container log")]
fn serve(config: Config, mut client: Client) -> Result<()> {
    let formula = trame_local::udb::formula::Executor::for_hub(
        &mut client,
        &config,
        env::var("TRACKER_FORMULA_PASSWORD").ok().as_deref(),
    )?;
    // the public link listener runs only where a port is given (the compose file sets it)
    let link_port = env::var("TRACKER_LINK_PORT")
        .ok()
        .filter(|p| !p.is_empty())
        .map(|p| p.parse::<u16>())
        .transpose()?;
    let bundle = match link_port.map(|_| link_dir()).transpose()? {
        Some(dir) => match links::Bundle::load(&dir) {
            Ok(bundle) => Some(bundle),
            Err(error) => {
                eprintln!("link viewer unavailable, /l/<token> answers 500: {error:#}");
                None
            }
        },
        None => None,
    };
    let hub = api::Hub::new(
        config.clone(),
        client,
        formula,
        bundle,
        &comment_links::WRITE_LIMITS,
    );
    let (api, links) = api::routers(&hub);
    tokio::runtime::Runtime::new()?.block_on(async {
        realtime::start(&hub, config);
        let expiring = std::sync::Arc::clone(&hub);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_mins(10)).await;
                expiring.handoffs.expire();
            }
        });
        match link_port {
            Some(port) => {
                tokio::try_join!(tls::serve(&api), tls::serve_plain(links, port)).map(|_| ())
            }
            None => tls::serve(&api).await,
        }
    })
}

#[expect(
    clippy::print_stderr,
    reason = "the CLI's notes go to stderr, the token to stdout"
)]
fn main() -> Result<()> {
    let config: Config = env::var("DATABASE_URL")
        .unwrap_or_else(|_| "postgres://tracker@trame-db:5432/tracker".into())
        .parse()?;
    let args: Vec<_> = env::args().skip(1).collect();
    let mut client = config.connect(NoTls)?;
    ensure_schema(&mut client)?;
    match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        ["token", "mint", node, rest @ ..] | ["mint", node, rest @ ..]
            if !node.is_empty() && rest.len() <= 1 =>
        {
            writeln!(
                io::stdout().lock(),
                "{}",
                auth::mint(&mut client, node, rest.first().copied())?
            )?;
            Ok(())
        }
        // onboard a guest in one step: user (role guest), device binding and token
        ["invite", name, node] if !name.is_empty() && !node.is_empty() => {
            let (user, token) = auth::invite(&mut client, name, node)?;
            eprintln!("guest '{name}' ({user}) invited for device '{node}' — token:");
            writeln!(io::stdout().lock(), "{token}")?;
            Ok(())
        }
        [] | ["serve"] => serve(config, client),
        _ => bail!(
            "usage: trame-hub [serve | token mint <node-id> [user-id] | invite <display-name> <node-id>]"
        ),
    }
}
