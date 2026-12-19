use axum::http::StatusCode;
use futures_util::future::BoxFuture;
use mongodb::{Database, bson::Document};
use serde_json::Value;

pub const PERSONAL_READ_OPERATIONS: [&str; 4] = [
    "listChats",
    "chatDetails",
    "chatMessages",
    "listNotifications",
];

pub type ProductCapabilities =
    for<'a> fn(
        &'a Database,
        &'a Document,
        bool,
    ) -> BoxFuture<'a, Result<(Vec<&'static str>, Vec<Value>), StatusCode>>;
