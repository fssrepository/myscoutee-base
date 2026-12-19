package document

import (
	"time"

	mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
)

const UserFriendshipCollection = "userFriendships"

type UserFriendship struct {
	ID            mongostore.MongoID `json:"id" bson:"_id"`
	LeftUserID    string             `json:"leftUserId" bson:"leftUserId"`
	RightUserID   string             `json:"rightUserId" bson:"rightUserId"`
	FriendsSince  *time.Time         `json:"friendsSince,omitempty" bson:"friendsSince,omitempty"`
	FirstEventID  string             `json:"firstEventId" bson:"firstEventId"`
	LastMetAt     *time.Time         `json:"lastMetAt,omitempty" bson:"lastMetAt,omitempty"`
	LastEventID   string             `json:"lastEventId" bson:"lastEventId"`
	LastEventName string             `json:"lastEventName" bson:"lastEventName"`
}
