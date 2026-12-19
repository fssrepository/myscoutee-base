package document

import mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"

const AccountPurgeJobCollection = "accountPurgeJobs"

type AccountPurgeJob struct {
	BaseGroupID    string             `json:"baseGroupId" bson:"baseGroupId"`
	ID             mongostore.MongoID `json:"id" bson:"_id"`
	UserID         string             `json:"userId" bson:"userId,omitempty"`
	UserHash       string             `json:"userHash" bson:"userHash"`
	Status         string             `json:"status" bson:"status"`
	Stage          string             `json:"stage" bson:"stage"`
	OwnedEventIDs  []string           `json:"ownedEventIds" bson:"ownedEventIds"`
	OwnedAssetIDs  []string           `json:"ownedAssetIds" bson:"ownedAssetIds"`
	RetryCount     *int32             `json:"retryCount,omitempty" bson:"retryCount,omitempty"`
	NextRetryAtISO string             `json:"nextRetryAtIso" bson:"nextRetryAtIso"`
	LockedUntilISO string             `json:"lockedUntilIso" bson:"lockedUntilIso"`
	StartedAtISO   string             `json:"startedAtIso" bson:"startedAtIso"`
	CompletedAtISO string             `json:"completedAtIso" bson:"completedAtIso"`
	LastError      string             `json:"lastError" bson:"lastError"`
	CreatedDate    string             `json:"createdDate" bson:"createdDate"`
	UpdatedDate    string             `json:"updatedDate" bson:"updatedDate"`
}
