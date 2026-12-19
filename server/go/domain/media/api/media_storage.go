package api

type StoredImageSet struct {
	ImageURL    string `json:"imageUrl" bson:"imageUrl"`
	OriginalURL string `json:"originalUrl" bson:"originalUrl"`
	SmallURL    string `json:"smallUrl" bson:"smallUrl"`
	MediumURL   string `json:"mediumUrl" bson:"mediumUrl"`
	LargeURL    string `json:"largeUrl" bson:"largeUrl"`
}

type StoredMediaObject struct {
	Bytes       []byte `json:"bytes" bson:"bytes"`
	ContentType string `json:"contentType" bson:"contentType"`
}
