package api

type AdminTelemetryEvent struct {
	EventKey      string            `json:"eventKey" bson:"eventKey"`
	Domain        string            `json:"domain" bson:"domain"`
	EntityID      string            `json:"entityId" bson:"entityId"`
	ActorUserID   string            `json:"actorUserId" bson:"actorUserId"`
	Amount        *int64            `json:"amount,omitempty" bson:"amount,omitempty"`
	OccurredAtISO string            `json:"occurredAtIso" bson:"occurredAtIso"`
	Tags          map[string]string `json:"tags" bson:"tags"`
}
