package dto

type OperatorNotificationRecipientsDTO struct {
	Users          []string `json:"users" bson:"users"`
	BootstrapEmail string   `json:"bootstrapEmail" bson:"bootstrapEmail"`
}
