use std::collections::HashSet;
pub fn distinct_ids<'a>(values: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut seen = HashSet::new();
    values
        .into_iter()
        .map(str::trim)
        .filter(|x| !x.is_empty() && seen.insert(*x))
        .map(String::from)
        .collect()
}
pub fn initials(value: &str) -> String {
    value
        .split_whitespace()
        .filter_map(|s| s.chars().next())
        .take(2)
        .filter_map(|c| c.to_uppercase().next())
        .collect()
}
pub fn iso(now: time::OffsetDateTime) -> String {
    let mut text = now
        .to_offset(time::UtcOffset::UTC)
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap();
    if let Some((_, f)) = text.split_once('.') {
        let extra = (3 - (f.len() - 1) % 3) % 3;
        text.pop();
        text.push_str(&"0".repeat(extra));
        text.push('Z')
    }
    text
}
pub(crate) fn sortable_instant(text: &str) -> Option<time::OffsetDateTime> {
    let s = text.trim();
    ["", "Z", ":00Z", "T00:00:00Z"].into_iter()
        .find_map(|suffix| parse_exact_instant(&format!("{s}{suffix}")))
}

pub fn sortable_date(text: &str) -> i64 {
    sortable_instant(text).map_or(0, |t| t.unix_timestamp_nanos().div_euclid(1_000_000) as i64)
}

pub fn trimmed_strings<'a>(values: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    values
        .into_iter()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}
pub fn first_non_blank<'a>(values: impl IntoIterator<Item = &'a str>) -> Option<&'a str> {
    values.into_iter().map(str::trim).find(|s| !s.is_empty())
}
pub(crate) fn valid_percent_escapes(raw: &str) -> bool {
    raw.split('%').skip(1).all(|part| {
        part.as_bytes().get(..2).is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
    })
}

pub fn parse_exact_instant(s: &str) -> Option<time::OffsetDateTime> {
    if !matches!(s.as_bytes().get(10), Some(b'T' | b't')) {
        return None;
    }
    time::OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339)
        .ok()
        .map(|t| t.to_offset(time::UtcOffset::UTC))
}
pub fn parse_instant(s: &str) -> Option<time::OffsetDateTime> {
    parse_exact_instant(s.trim())
}
pub fn max_instant(
    a: Option<time::OffsetDateTime>,
    b: Option<time::OffsetDateTime>,
) -> Option<time::OffsetDateTime> {
    a.max(b)
}

/// Reproduce String.hashCode for data exchanged with Java clients.
pub fn java_string_hash(s: &str) -> i32 {
    s.encode_utf16()
        .fold(0_i32, |h, c| h.wrapping_mul(31).wrapping_add(c as i32))
}

/// Compatible with UUID.nameUUIDFromBytes for existing data keys.
pub fn name_uuid(value: &str) -> String {
    use md5::{Digest, Md5};
    use uuid::Uuid;
    let mut b: [u8; 16] = Md5::digest(value.as_bytes()).into();
    b[6] = b[6] & 15 | 0x30;
    b[8] = b[8] & 63 | 0x80;
    Uuid::from_bytes(b).to_string()
}

/// Matches the identifier of an existing Java job receipt.
pub fn receipt_id(payload: &str) -> String {
    use md5::{Digest, Md5};
    hex::encode(Md5::digest(payload.as_bytes()))
}
