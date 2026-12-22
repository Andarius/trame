#![allow(
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "CLI output is the product; stderr is the app log"
)]

pub mod agent;
pub mod artifact;
pub mod banner;
pub mod board;
pub mod bot;
pub mod claude_hook;
pub mod cli;
pub mod comment;
pub mod config;
pub mod connectors;
pub mod db;
pub mod digest;
pub mod due;
pub mod help;
pub mod mcp;
pub mod miniapp;
pub mod open;
pub mod page;
pub mod plugin_cmd;
pub mod plugins;
pub mod presence;
pub mod query;
pub mod refs;
pub mod rules;
pub mod setup;
mod spawn;
pub mod target;
pub mod track;
pub mod watch;
