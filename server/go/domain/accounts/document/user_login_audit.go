package document

import mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"

const UserLoginAuditCollection = "userLoginAudits"

type UserLoginAudit struct {
	ID              mongostore.MongoID `json:"id" bson:"_id"`
	AttemptID       string             `json:"attemptId" bson:"attemptId"`
	UserID          string             `json:"userId" bson:"userId"`
	SessionID       string             `json:"sessionId" bson:"sessionId"`
	ClientLabel     string             `json:"clientLabel" bson:"clientLabel"`
	Browser         string             `json:"browser" bson:"browser"`
	OperatingSystem string             `json:"operatingSystem" bson:"operatingSystem"`
	DeviceType      string             `json:"deviceType" bson:"deviceType"`
	Provider        string             `json:"provider" bson:"provider"`
	Outcome         string             `json:"outcome" bson:"outcome"`
	SourceAddress   string             `json:"sourceAddress" bson:"sourceAddress"`
	UserAgentHash   string             `json:"userAgentHash" bson:"userAgentHash"`
	AttemptedAtISO  string             `json:"attemptedAtIso" bson:"attemptedAtIso"`
}
