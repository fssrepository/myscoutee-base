package document

import "time"

const MediaDeletions = "mediaDeletions"

type MediaDeletion struct {
	ID                   string     `bson:"_id"`
	BaseGroupID          *string    `bson:"baseGroupId"`
	Key                  string     `bson:"key"`
	CreatedAt            time.Time  `bson:"createdAt"`
	NextAttemptAt        *time.Time `bson:"nextAttemptAt"`
	Attempts             int        `bson:"attempts"`
	Claim                string     `bson:"claim"`
	LastError            string     `bson:"lastError"`
	Status               string     `bson:"status"`
	RetryTaskID          string     `bson:"retryTaskId"`
	RetryJobStartedAtISO string     `bson:"retryJobStartedAtIso"`
}
