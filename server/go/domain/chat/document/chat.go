package document

type SupportCaseAssigneeRecord struct {
	UserID   string `json:"userId" bson:"userId"`
	Name     string `json:"name" bson:"name"`
	Initials string `json:"initials" bson:"initials"`
}

type SupportCaseRecord struct {
	Status       string                     `json:"status" bson:"status"`
	Assignee     *SupportCaseAssigneeRecord `json:"assignee,omitempty" bson:"assignee,omitempty"`
	UpdatedAtISO string                     `json:"updatedAtIso" bson:"updatedAtIso"`
}
