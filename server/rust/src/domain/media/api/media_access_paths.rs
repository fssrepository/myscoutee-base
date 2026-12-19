use regex::Regex;
use std::sync::LazyLock;
static SEGMENT: LazyLock<Regex> = LazyLock::new(|| Regex::new("[^a-zA-Z0-9._-]+").unwrap());
pub fn storage_segment(s: &str) -> String {
    SEGMENT.replace_all(s.trim(), "-").trim_matches('-').into()
}
pub fn valid_key(key: &str) -> bool {
    !key.trim().is_empty()
        && key.encode_utf16().count() <= 2048
        && !key.bytes().any(|b| b < 32 || b == 127 || b == b'\\')
        && key.split('/').all(|s| !matches!(s, "" | "." | ".."))
}
pub fn public_key(key: &str) -> bool {
    valid_key(key)
        && [
            "public/demo/",
            "public/branding/",
            "images/demo-profiles/",
            "images/demo-assets/",
            "images/demo-events/",
            "images/system/",
            "payment-cards/",
            "seeded-help/",
        ]
        .iter()
        .any(|p| key.starts_with(p))
}
fn decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    for (i, c) in b.iter().enumerate() {
        if *c == b'%'
            && !b
                .get(i + 1..i + 3)
                .is_some_and(|p| p.iter().all(u8::is_ascii_hexdigit))
        {
            return None;
        }
    }
    url::form_urlencoded::parse(format!("key={s}").as_bytes())
        .next()
        .map(|(_, v)| v.into_owned())
}
pub fn owned_image_reference(reference: &str, owner: &str) -> bool {
    if !reference.starts_with("/api/media/") && !reference.starts_with("/media/") {
        return true;
    }
    let Some((_, query)) = reference.split('#').next().unwrap_or("").split_once('?') else {
        return false;
    };
    if query.contains('&') {
        return false;
    }
    let Some(k) = query.strip_prefix("key=").and_then(decode) else {
        return false;
    };
    if !valid_key(&k) {
        return false;
    }
    if public_key(&k) {
        return true;
    }
    matches!(k.strip_prefix("private/").unwrap_or(&k).split('/').collect::<Vec<_>>().as_slice(),["images",id,_,_,..] if *id==storage_segment(owner))
}
pub fn extract_key(value: &str) -> Option<String> {
    let s = value.trim();
    if s.is_empty() {
        return None;
    }
    if !s.contains("/media/public") && !s.contains("/media/private") {
        return (!s.contains('/')).then(|| s.into());
    }
    decode(s.split_once("key=")?.1.split('&').next()?)
}
pub fn image_group(key: &str) -> Option<&str> {
    let key = key.trim();
    if !valid_key(key)
        || ![
            "images/",
            "private/images/",
            "public/demo/images/",
            "public/branding/images/",
        ]
        .iter()
        .any(|p| key.starts_with(p))
    {
        return None;
    }
    let (group, name) = key.rsplit_once('/')?;
    matches!(
        name,
        "original" | "small.webp" | "medium.webp" | "large.webp"
    )
    .then_some(group)
}
pub fn managed_image_set_group_key(reference: &str) -> Option<String> {
    image_group(&extract_key(reference)?).map(String::from)
}

pub fn encoded_key(key: &str) -> String {
    url::form_urlencoded::byte_serialize(key.as_bytes())
        .collect::<String>()
        .replace("%2F", "/")
        .replace('+', "%20")
        .replace("%7E", "~")
}
