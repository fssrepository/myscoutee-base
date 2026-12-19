package dto

type HostConfidenceFactsDTO struct {
	AverageRating       *float64 `json:"averageRating,omitempty" bson:"averageRating,omitempty"`
	PeopleMet           *int32   `json:"peopleMet,omitempty" bson:"peopleMet,omitempty"`
	TotalEvents         *int32   `json:"totalEvents,omitempty" bson:"totalEvents,omitempty"`
	RepeatCount         *int32   `json:"repeatCount,omitempty" bson:"repeatCount,omitempty"`
	TraitEvidenceCounts []*int32 `json:"traitEvidenceCounts" bson:"traitEvidenceCounts"`
}
