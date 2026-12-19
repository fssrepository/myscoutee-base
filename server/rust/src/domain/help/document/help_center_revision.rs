impl HelpCenterRevision {
    pub const COLLECTION: &'static str = "helpCenterRevisions";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HelpCenterRevision {
    #[serde(rename = "_id", with = "crate::common::mongo_id")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub base_group_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub document_type: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub lang: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub context_key: String,
    #[serde(alias = "system")]
    pub is_system: bool,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub language_label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active: Option<bool>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub title: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub summary: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub description: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub header_color: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub presentation: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub sections: Vec<HelpCenterSection>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub created_date: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub created_user: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub updated_date: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub updated_user: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HelpCenterSection {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub base_group_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub icon: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub title: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub blurb: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub content_html: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub image_urls: Vec<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub panel_span: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub optional: Option<bool>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub guide_step_id: String,
}
