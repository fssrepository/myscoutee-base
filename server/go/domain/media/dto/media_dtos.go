package dto

import (
	"errors"
	"regexp"
	"strings"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
)

type ImageDetailsDTO struct {
	Location string               `json:"location" bson:"location"`
	Caption  string               `json:"caption" bson:"caption"`
	Event    *ImageEventReference `json:"event,omitempty" bson:"event,omitempty"`
}

type ImageEventReference struct {
	ID            string `json:"id" bson:"id"`
	Title         string `json:"title" bson:"title"`
	OrganizerID   string `json:"organizerId" bson:"organizerId"`
	OrganizerName string `json:"organizerName" bson:"organizerName"`
	Location      string `json:"location" bson:"location"`
}

type MediaImageImportRequestDTO struct {
	OwnerID  string `json:"ownerId" bson:"ownerId"`
	EntityID string `json:"entityId" bson:"entityId"`
	ImageURL string `json:"imageUrl" bson:"imageUrl"`
}

type MediaImageSetDTO struct {
	OriginalURL string `json:"originalUrl" bson:"originalUrl"`
	SmallURL    string `json:"smallUrl" bson:"smallUrl"`
	MediumURL   string `json:"mediumUrl" bson:"mediumUrl"`
	LargeURL    string `json:"largeUrl" bson:"largeUrl"`
}

type MediaImageUploadResponseDTO struct {
	Uploaded    *bool             `json:"uploaded,omitempty" bson:"uploaded,omitempty"`
	ImageURL    string            `json:"imageUrl" bson:"imageUrl"`
	URL         string            `json:"url" bson:"url"`
	ImageSet    *MediaImageSetDTO `json:"imageSet,omitempty" bson:"imageSet,omitempty"`
	OriginalURL string            `json:"originalUrl" bson:"originalUrl"`
	SmallURL    string            `json:"smallUrl" bson:"smallUrl"`
	MediumURL   string            `json:"mediumUrl" bson:"mediumUrl"`
	LargeURL    string            `json:"largeUrl" bson:"largeUrl"`
}

type MediaUploadResponseDTO struct {
	Uploaded *bool  `json:"uploaded,omitempty" bson:"uploaded,omitempty"`
	URL      string `json:"url" bson:"url"`
}

var spaces = regexp.MustCompile(`[\s\v]+`)

func NormalizeImageDetails(details map[string]ImageDetailsDTO, urls []string) (map[string]ImageDetailsDTO, error) {
	result := map[string]ImageDetailsDTO{}
	for _, u := range urls {
		d, ok := details[u]
		if !ok {
			continue
		}
		d.Location = strings.TrimSpace(d.Location)
		d.Caption = strings.TrimSpace(spaces.ReplaceAllString(d.Caption, " "))
		if util.Length(d.Location) > 240 || util.Length(d.Caption) > 40 {
			return nil, errors.New("Image details exceed the allowed length")
		}
		result[u] = d
	}
	return result, nil
}
