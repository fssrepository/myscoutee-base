#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ImageDetailsDto {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub location: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub caption: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event: Option<ImageEventReference>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ImageEventReference {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub title: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub organizer_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub organizer_name: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub location: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MediaImageImportRequestDto {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub owner_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub entity_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub image_url: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MediaImageSetDto {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub original_url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub small_url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub medium_url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub large_url: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MediaImageUploadResponseDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uploaded: Option<bool>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub image_url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_set: Option<MediaImageSetDto>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub original_url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub small_url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub medium_url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub large_url: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MediaUploadResponseDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uploaded: Option<bool>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub url: String,
}

use regex::Regex;
use std::{collections::BTreeMap, sync::LazyLock};
static SPACE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?-u)\s+").unwrap());
pub fn normalize_image_details(
    details: &BTreeMap<String, ImageDetailsDto>,
    urls: &[String],
) -> Result<BTreeMap<String, ImageDetailsDto>, &'static str> {
    let mut out = BTreeMap::new();
    for url in urls {
        let Some(mut v) = details.get(url).cloned() else {
            continue;
        };
        v.location = v.location.trim().into();
        v.caption = SPACE.replace_all(&v.caption, " ").trim().into();
        if v.location.encode_utf16().count() > 240 || v.caption.encode_utf16().count() > 40 {
            return Err("Image details exceed the allowed length");
        }
        out.insert(url.clone(), v);
    }
    Ok(out)
}
