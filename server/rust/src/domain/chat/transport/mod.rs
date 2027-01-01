use super::{ChatDirectoryEntryDto, ChatUnreadVersionDto};
use crate::common::{
    bootstrap::Error,
    transport::{Remote, RemoteError, query_path},
};
use std::collections::BTreeMap;
pub const ENTRY: &str = "/_internal/v1/chat/directory/entry";
pub const ENTRIES: &str = "/_internal/v1/chat/directory/entries";
pub const UNREAD: &str = "/_internal/v1/chat/directory/unread-version";
pub const COUNTS: &str = "/_internal/v1/chat/directory/support-counts";
pub const VISIBILITY: &str = "/_internal/v1/chat/media-visibility";
pub const MAX_RESPONSE: usize = 2 << 20;
pub async fn find_by_owner(
    remote: &Remote<'_>,
    owner: Option<&str>,
    chat: Option<&str>,
) -> Result<Option<ChatDirectoryEntryDto>, Error> {
    let path = query_path(ENTRY, &[("ownerId", owner), ("chatId", chat)])?;
    match remote
        .read(&path, "chat.directory-entry", MAX_RESPONSE)
        .await
    {
        Ok(v) => Ok(Some(v)),
        Err(e)
            if e.downcast_ref::<RemoteError>().is_some_and(|err| {
                err.status == 404 && err.code.as_deref() == Some("NOT_FOUND")
            }) =>
        {
            Ok(None)
        }
        Err(e) => Err(e),
    }
}
pub async fn find_by_chat(
    remote: &Remote<'_>,
    chat: Option<&str>,
) -> Result<Vec<ChatDirectoryEntryDto>, Error> {
    remote
        .read(
            &query_path(ENTRIES, &[("chatId", chat)])?,
            "chat.directory-entries",
            MAX_RESPONSE,
        )
        .await
}
pub async fn unread_version(remote: &Remote<'_>, owner: Option<&str>) -> Result<String, Error> {
    let result: ChatUnreadVersionDto = remote
        .read(
            &query_path(UNREAD, &[("ownerId", owner)])?,
            "chat.unread-version",
            4096,
        )
        .await?;
    Ok(result.version)
}
pub async fn support_case_counts(
    remote: &Remote<'_>,
    group: Option<&str>,
) -> Result<BTreeMap<String, i32>, Error> {
    let counts: BTreeMap<String, i32> = remote
        .read(
            &query_path(COUNTS, &[("baseGroupId", group)])?,
            "chat.support-counts",
            65536,
        )
        .await?;
    if counts.values().any(|v| *v < 0) {
        return Err("invalid support case count".into());
    }
    Ok(counts)
}
pub mod chat_privacy;

#[cfg(test)]
pub(super) mod tests;
