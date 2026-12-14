mod api;
mod auth;
mod tls;

use anyhow::{Result, bail};
use postgres::{Config, NoTls};
use std::{
    env,
    io::{self, Write as _},
};

fn main() -> Result<()> {
    let config: Config = env::var("DATABASE_URL")
        .unwrap_or_else(|_| "postgres://tracker@trame-db:5432/tracker".into())
        .parse()?;
    let args: Vec<_> = env::args().skip(1).collect();
    let mut client = config.connect(NoTls)?;
    auth::ensure_schema(&mut client)?;
    trame_local::artifact_links::ensure_schema(&mut client)?;
    match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        ["token", "mint", node, rest @ ..] if !node.is_empty() && rest.len() <= 1 => {
            writeln!(
                io::stdout().lock(),
                "{}",
                auth::mint(&mut client, node, rest.first().copied())?
            )?;
            Ok(())
        }
        [] | ["serve"] => {
            let formula = trame_local::udb::formula::Executor::for_hub(
                &mut client,
                &config,
                env::var("TRACKER_FORMULA_PASSWORD").ok().as_deref(),
            )?;
            let (api, links) = api::routers(config, client, formula);
            // the public link listener runs only where a port is given (the compose file sets it)
            let link_port = env::var("TRACKER_LINK_PORT")
                .ok()
                .filter(|p| !p.is_empty())
                .map(|p| p.parse::<u16>())
                .transpose()?;
            tokio::runtime::Runtime::new()?.block_on(async {
                match link_port {
                    Some(port) => tokio::try_join!(tls::serve(&api), tls::serve_plain(links, port))
                        .map(|_| ()),
                    None => tls::serve(&api).await,
                }
            })
        }
        _ => bail!("usage: trame-hub [serve | token mint <node-id> [user-id]]"),
    }
}
