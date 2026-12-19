package api

import "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/dto"

type ScoringProfile struct {
	ID                  string                     `json:"id" bson:"id"`
	UserID              string                     `json:"userId" bson:"userId"`
	WorkspaceGroupID    string                     `json:"workspaceGroupId" bson:"workspaceGroupId"`
	SyncKey             string                     `json:"syncKey" bson:"syncKey"`
	City                string                     `json:"city" bson:"city"`
	Physique            string                     `json:"physique" bson:"physique"`
	Languages           []string                   `json:"languages" bson:"languages"`
	Horoscope           string                     `json:"horoscope" bson:"horoscope"`
	Gender              string                     `json:"gender" bson:"gender"`
	HostTier            string                     `json:"hostTier" bson:"hostTier"`
	TraitLabel          string                     `json:"traitLabel" bson:"traitLabel"`
	Headline            string                     `json:"headline" bson:"headline"`
	About               string                     `json:"about" bson:"about"`
	Age                 *int32                     `json:"age" bson:"age"`
	Height              string                     `json:"height" bson:"height"`
	Completion          *int32                     `json:"completion" bson:"completion"`
	Affinity            *float64                   `json:"affinity" bson:"affinity"`
	LocationCoordinates *Coordinates               `json:"locationCoordinates" bson:"locationCoordinates"`
	ProfileDetails      []ProfileDetailGroupRecord `json:"profileDetails" bson:"profileDetails"`
	Impressions         *UserImpressionsRecord     `json:"impressions" bson:"impressions"`
}

type Coordinates struct {
	Latitude  *float64 `json:"latitude" bson:"latitude"`
	Longitude *float64 `json:"longitude" bson:"longitude"`
}

type ProfileDetailGroupRecord struct {
	Title string                   `json:"title" bson:"title"`
	Rows  []ProfileDetailRowRecord `json:"rows" bson:"rows"`
}

type ProfileDetailRowRecord struct {
	LabelKey string   `json:"labelKey" bson:"labelKey"`
	Value    string   `json:"value" bson:"value"`
	Privacy  string   `json:"privacy" bson:"privacy"`
	Options  []string `json:"options" bson:"options"`
}

type UserImpressionsRecord struct {
	Host   *UserImpressionsSectionRecord `json:"host" bson:"host"`
	Member *UserImpressionsSectionRecord `json:"member" bson:"member"`
}

type UserImpressionsSectionRecord struct {
	UnreadCount       *int32                        `json:"unreadCount" bson:"unreadCount"`
	AverageRating     *float64                      `json:"averageRating" bson:"averageRating"`
	PeopleMet         *int32                        `json:"peopleMet" bson:"peopleMet"`
	TotalEvents       *int32                        `json:"totalEvents" bson:"totalEvents"`
	RepeatCount       *int32                        `json:"repeatCount" bson:"repeatCount"`
	NoShowCount       *int32                        `json:"noShowCount" bson:"noShowCount"`
	VibeBadges        []string                      `json:"vibeBadges" bson:"vibeBadges"`
	PersonalityBadges []string                      `json:"personalityBadges" bson:"personalityBadges"`
	PersonalityTraits []*UserPersonalityTraitRecord `json:"personalityTraits" bson:"personalityTraits"`
	CategoryBadges    []string                      `json:"categoryBadges" bson:"categoryBadges"`
}

type UserPersonalityTraitRecord struct {
	ID             string `json:"id" bson:"id"`
	Label          string `json:"label" bson:"label"`
	Percent        *int32 `json:"percent" bson:"percent"`
	EvidenceCount  *int32 `json:"evidenceCount" bson:"evidenceCount"`
	LastRatedAtISO string `json:"lastRatedAtIso" bson:"lastRatedAtIso"`
}

func (p ScoringProfile) HostConfidenceFacts() *dto.HostConfidenceFactsDTO {
	if p.Impressions == nil || p.Impressions.Host == nil {
		return nil
	}
	h := p.Impressions.Host
	var counts []*int32
	if h.PersonalityTraits != nil {
		counts = make([]*int32, len(h.PersonalityTraits))
		for i, t := range h.PersonalityTraits {
			if t != nil {
				counts[i] = t.EvidenceCount
			}
		}
	}
	return &dto.HostConfidenceFactsDTO{AverageRating: h.AverageRating, PeopleMet: h.PeopleMet, TotalEvents: h.TotalEvents, RepeatCount: h.RepeatCount, TraitEvidenceCounts: counts}
}
