package api

type EmailSendResult struct {
	Accepted          bool   `json:"accepted"`
	ProviderMessageID string `json:"providerMessageId,omitempty"`
	ErrorMessage      string `json:"errorMessage,omitempty"`
	OutcomeUnknown    bool   `json:"outcomeUnknown"`
	Retryable         bool   `json:"retryable"`
	RetryAfterSeconds int64  `json:"retryAfterSeconds"`
	Suppressed        bool   `json:"suppressed"`
}

func Unknown(message string) EmailSendResult {
	return EmailSendResult{OutcomeUnknown: true, ErrorMessage: message}
}

func Retryable(message string, afterSeconds int64) EmailSendResult {
	return EmailSendResult{Retryable: true, ErrorMessage: message, RetryAfterSeconds: max(0, afterSeconds)}
}

func Unsubscribed() EmailSendResult {
	return EmailSendResult{Suppressed: true, ErrorMessage: "Recipient unsubscribed."}
}
