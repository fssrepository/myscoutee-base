package dto

type FeedCountersRecord struct {
	Revision int64             `json:"revision" bson:"revision"`
	Counts   map[string]*int64 `json:"counts" bson:"counts"`
}
