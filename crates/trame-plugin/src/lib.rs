//! `plugins::api` of trame-local, under the same names, for a plugin that runs as its own program.
#[cfg(feature = "serve")]
mod api;
mod contract;
#[cfg(feature = "serve")]
mod db;
mod plugin;
#[cfg(feature = "serve")]
mod serve;
#[cfg(feature = "serve")]
pub mod settings;

#[cfg(feature = "serve")]
pub use api::*;
pub use contract::*;
#[cfg(feature = "serve")]
pub use db::*;
pub use plugin::*;
#[cfg(feature = "serve")]
pub use serve::{manifest, serve};
