package dto

type Delivery struct {
	Mode   string `json:"mode" bson:"mode"`
	URL    string `json:"url" bson:"url"`
	Secret string `json:"secret" bson:"secret"`
}

type Failure struct {
	Code    int32             `json:"code" bson:"code"`
	Message string            `json:"message" bson:"message"`
	Data    map[string]string `json:"data" bson:"data"`
}

type Request struct {
	Name      string         `json:"name" bson:"name"`
	Arguments map[string]any `json:"arguments" bson:"arguments"`
	Delivery  *Delivery      `json:"delivery,omitempty" bson:"delivery,omitempty"`
	TtlMs     *int64         `json:"ttlMs,omitempty" bson:"ttlMs,omitempty"`
	Cursor    *string        `json:"cursor" bson:"cursor"`
}

type Subscribed struct {
	ID            string  `json:"id" bson:"id"`
	RefreshBefore string  `json:"refreshBefore" bson:"refreshBefore"`
	Cursor        *string `json:"cursor" bson:"cursor"`
	Truncated     bool    `json:"truncated" bson:"truncated"`
}
