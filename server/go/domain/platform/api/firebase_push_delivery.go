package api

type FirebaseBatchSendResult struct {
	SuccessCount int32                     `json:"successCount" bson:"successCount"`
	FailureCount int32                     `json:"failureCount" bson:"failureCount"`
	Responses    []FirebaseTokenSendResult `json:"responses" bson:"responses"`
}

type FirebaseTokenSendResult struct {
	Successful bool   `json:"successful" bson:"successful"`
	ErrorCode  string `json:"errorCode" bson:"errorCode"`
}

type PushMessage struct {
	Token   string            `json:"token" bson:"token"`
	Topic   string            `json:"topic" bson:"topic"`
	Data    map[string]string `json:"data" bson:"data"`
	WebPush *WebPush          `json:"webPush,omitempty" bson:"webPush,omitempty"`
}

type PushMulticast struct {
	Tokens  []string          `json:"tokens" bson:"tokens"`
	Data    map[string]string `json:"data" bson:"data"`
	WebPush *WebPush          `json:"webPush,omitempty" bson:"webPush,omitempty"`
}

type WebPush struct {
	Title           string `json:"title" bson:"title"`
	Body            string `json:"body" bson:"body"`
	Icon            string `json:"icon" bson:"icon"`
	Badge           string `json:"badge" bson:"badge"`
	Tag             string `json:"tag" bson:"tag"`
	TimestampMillis int64  `json:"timestampMillis" bson:"timestampMillis"`
	Urgency         string `json:"urgency" bson:"urgency"`
	Link            string `json:"link" bson:"link"`
}
