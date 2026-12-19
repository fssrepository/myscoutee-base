#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ScoringProfile {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub workspace_group_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub sync_key: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub city: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub physique: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub languages: Vec<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub horoscope: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub gender: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub host_tier: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub trait_label: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub headline: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub about: String,
    pub age: Option<i32>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub height: String,
    pub completion: Option<i32>,
    pub affinity: Option<f64>,
    pub location_coordinates: Option<Coordinates>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub profile_details: Vec<ProfileDetailGroupRecord>,
    pub impressions: Option<UserImpressionsRecord>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Coordinates {
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ProfileDetailGroupRecord {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub title: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub rows: Vec<ProfileDetailRowRecord>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ProfileDetailRowRecord {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub label_key: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub value: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub privacy: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub options: Vec<String>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct UserImpressionsRecord {
    pub host: Option<UserImpressionsSectionRecord>,
    pub member: Option<UserImpressionsSectionRecord>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct UserImpressionsSectionRecord {
    pub unread_count: Option<i32>,
    pub average_rating: Option<f64>,
    pub people_met: Option<i32>,
    pub total_events: Option<i32>,
    pub repeat_count: Option<i32>,
    pub no_show_count: Option<i32>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub vibe_badges: Vec<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub personality_badges: Vec<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub personality_traits: Vec<Option<UserPersonalityTraitRecord>>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub category_badges: Vec<String>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct UserPersonalityTraitRecord {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub label: String,
    pub percent: Option<i32>,
    pub evidence_count: Option<i32>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub last_rated_at_iso: String,
}

use crate::domain::accounts::HostConfidenceFactsDto;
impl ScoringProfile {
    pub fn host_confidence_facts(&self) -> Option<HostConfidenceFactsDto> {
        let h = self.impressions.as_ref()?.host.as_ref()?;
        Some(HostConfidenceFactsDto {
            average_rating: h.average_rating,
            people_met: h.people_met,
            total_events: h.total_events,
            repeat_count: h.repeat_count,
            trait_evidence_counts: h
                .personality_traits
                .iter()
                .map(|t| t.as_ref()?.evidence_count)
                .collect(),
        })
    }
}
