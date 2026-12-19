package dto

type I18nBundleResponseDTO struct {
	Lang    string            `json:"lang" bson:"lang"`
	Version string            `json:"version" bson:"version"`
	Data    map[string]string `json:"data" bson:"data"`
}
