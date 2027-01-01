//! Shared MyScoutee HTTP and MongoDB infrastructure.
pub mod common;

pub mod domain;

#[cfg(test)]
#[path = "../tests/support/mod.rs"]
mod mongo_test;
