pub fn page_limit(limit: i32) -> Result<(), &'static str> {
    if (1..=100).contains(&limit) {
        Ok(())
    } else {
        Err("limit must be between 1 and 100.")
    }
}
pub fn found<T>(value: Option<T>) -> Result<T, axum::http::StatusCode> {
    value.ok_or(axum::http::StatusCode::NOT_FOUND)
}
