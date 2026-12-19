package api

type EmailSendRequest struct {
	ToEmail   string            `json:"toEmail"`
	ToName    string            `json:"toName"`
	Subject   string            `json:"subject"`
	HTMLBody  string            `json:"htmlBody"`
	TextBody  string            `json:"textBody"`
	FromEmail string            `json:"fromEmail"`
	FromName  string            `json:"fromName"`
	ReplyTo   string            `json:"replyTo"`
	Category  string            `json:"category"`
	Metadata  map[string]string `json:"metadata"`
}
