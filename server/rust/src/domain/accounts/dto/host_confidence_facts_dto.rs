#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HostConfidenceFactsDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub average_rating: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub people_met: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_events: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repeat_count: Option<i32>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub trait_evidence_counts: Vec<Option<i32>>,
}
