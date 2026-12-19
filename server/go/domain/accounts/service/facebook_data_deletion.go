package service

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"strings"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/dto"
)

func FacebookStatusPage(code string) string {
	code = strings.TrimSpace(code)
	body := `<p>No confirmation code was provided. If you requested deletion through Meta/Facebook, use the status URL returned with the confirmation response.</p>`
	if code != "" {
		escape := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", "\"", "&quot;", "'", "&#39;")
		body = `<p>Confirmation code: <strong>` + escape.Replace(code) + `</strong></p><p>The deletion request has been received. If it matches an existing MyScoutee account, that account is scheduled for deletion through the same account deletion flow used in the app.</p>`
	}
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>MyScoutee data deletion status</title><style>body{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;background:#f6f7fb;color:#10233f;}main{max-width:720px;margin:48px auto;padding:32px;background:#fff;border:1px solid #d8e0ee;border-radius:12px;box-shadow:0 16px 40px rgba(16,35,63,.08);}h1{margin:0 0 12px;font-size:28px;line-height:1.15;}p{font-size:16px;line-height:1.6;color:#41516d;}strong{color:#10233f;}</style></head><body><main><h1>MyScoutee data deletion status</h1>` + body + `<p>Deleted accounts can be reactivated within 30 days. After that window, eligible account data is permanently purged or anonymized according to the privacy policy.</p></main></body></html>`
}

func FacebookDeletionID(signed, secret string) string {
	if strings.TrimSpace(secret) == "" {
		return ""
	}
	signature, payload, ok := strings.Cut(strings.TrimSpace(signed), ".")
	if !ok || signature == "" || payload == "" {
		return ""
	}
	decode := func(s string) ([]byte, error) {
		if strings.ContainsAny(s, "\r\n") {
			return nil, base64.CorruptInputError(0)
		}
		return base64.URLEncoding.DecodeString(s + strings.Repeat("=", (4-len(s)%4)%4))
	}
	actual, err := decode(signature)
	if err != nil {
		return ""
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(payload))
	if !hmac.Equal(actual, mac.Sum(nil)) {
		return ""
	}
	body, err := decode(payload)
	if err != nil {
		return ""
	}
	var data struct {
		Algorithm string          `json:"algorithm"`
		ID        json.RawMessage `json:"user_id"`
	}
	if json.Unmarshal(body, &data) != nil {
		return ""
	}
	if alg := strings.TrimSpace(data.Algorithm); alg != "" && !strings.EqualFold(alg, "HMAC-SHA256") {
		return ""
	}
	var id string
	if json.Unmarshal(data.ID, &id) != nil {
		var number json.Number
		if json.Unmarshal(data.ID, &number) != nil {
			return ""
		}
		id = number.String()
	}
	return strings.TrimSpace(id)
}

func FacebookConfirmation(id string) dto.FacebookDataDeletionResponse {
	hash := sha256.Sum256([]byte(strings.TrimSpace(id)))
	code := fmt.Sprintf("FB%X", hash[:12])
	origin, set := os.LookupEnv("EMAIL_BASE_URL")
	if !set {
		origin = "http://localhost"
		if os.Getenv("SPRING_PROFILES_ACTIVE") == "prod" {
			origin = "https://localhost"
		}
	}
	origin = strings.TrimSpace(origin)
	if origin == "" {
		origin = "https://myscoutee.com"
	}
	return dto.FacebookDataDeletionResponse{URL: strings.TrimRight(origin, "/") + "/api/auth/facebook/data-deletion/status?code=" + code, ConfirmationCode: code}
}
