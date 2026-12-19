package service

import (
	"context"
	"crypto/ecdh"
	"encoding/base64"
	"net/url"
	"strings"
)

type WebConfiguration struct{ APIKey, AuthDomain, StorageBucket, MessagingSenderID, AppID, MeasurementID, VAPIDKey string }

func (c WebConfiguration) normalized() WebConfiguration {
	for _, p := range []*string{&c.APIKey, &c.AuthDomain, &c.StorageBucket, &c.MessagingSenderID, &c.AppID, &c.MeasurementID, &c.VAPIDKey} {
		*p = strings.TrimSpace(*p)
	}
	return c
}

func (f *Firebase) verifyWeb(ctx context.Context, c WebConfiguration) error {
	if c.APIKey == "" || c.AuthDomain == "" || c.MessagingSenderID == "" || c.AppID == "" || c.AppID == "." || c.AppID == ".." {
		return errFirebase
	}
	actual, err := f.call(ctx, "https://firebase.googleapis.com/v1beta1/projects/"+url.PathEscape(f.Project)+"/webApps/"+url.PathEscape(c.AppID)+"/config", nil, "")
	if err != nil {
		return err
	}
	for name, want := range map[string]string{"projectId": f.Project, "appId": c.AppID, "apiKey": c.APIKey, "messagingSenderId": c.MessagingSenderID, "projectNumber": c.MessagingSenderID, "measurementId": c.MeasurementID, "storageBucket": c.StorageBucket} {
		got := field(actual, name)
		if want != "" && want != got && !(name == "storageBucket" && got == "") {
			return errFirebase
		}
	}
	return nil
}

func (f *Firebase) TestAuthentication(ctx context.Context, c WebConfiguration) error {
	c = c.normalized()
	if err := f.verifyWeb(ctx, c); err != nil {
		return err
	}
	admin := "https://identitytoolkit.googleapis.com/v2/projects/" + url.PathEscape(f.Project)
	config, err := f.call(ctx, admin+"/config?fields="+url.QueryEscape("name,authorizedDomains,signIn(email(enabled,passwordRequired))"), nil, "")
	if err != nil {
		return err
	}
	domains, _ := config["authorizedDomains"].([]any)
	authorized := false
	domain := strings.TrimRight(c.AuthDomain, ".")
	for _, v := range domains {
		if d, ok := v.(string); ok && domain != "" && strings.EqualFold(strings.TrimRight(strings.TrimSpace(d), "."), domain) {
			authorized = true
		}
	}
	if !authorized || child(child(config, "signIn"), "email")["enabled"] != true {
		return errFirebase
	}
	provider, err := f.call(ctx, admin+"/defaultSupportedIdpConfigs/google.com?fields=name%2Cenabled%2CclientId", nil, "")
	if err != nil || provider["enabled"] != true || field(provider, "clientId") == "" || !strings.HasSuffix(field(provider, "name"), "/defaultSupportedIdpConfigs/google.com") {
		return errFirebase
	}
	origin := "https://" + c.AuthDomain
	result, err := f.call(ctx, "https://identitytoolkit.googleapis.com/v1/accounts:createAuthUri?key="+url.QueryEscape(c.APIKey), record{"providerId": "google.com", "continueUri": origin + "/entry"}, origin)
	if err != nil || field(result, "providerId") != "google.com" || field(result, "authUri") == "" || field(result, "sessionId") == "" {
		return errFirebase
	}
	_, err = f.call(ctx, "https://identitytoolkit.googleapis.com/v1/projects/"+url.PathEscape(f.Project)+"/accounts:lookup", record{"localId": []string{"myscoutee-operator-capability-test"}}, "")
	return err
}

func (f *Firebase) SendTestMessage(ctx context.Context, c WebConfiguration, token, extra, title string) error {
	c = c.normalized()
	token = strings.TrimSpace(token)
	extra = strings.TrimSpace(extra)
	title = strings.TrimSpace(title)
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(c.VAPIDKey, "="))
	if err != nil || token == "" || title == "" {
		return errFirebase
	}
	if _, err := ecdh.P256().NewPublicKey(raw); err != nil {
		return errFirebase
	}
	if err := f.verifyWeb(ctx, c); err != nil {
		return err
	}
	for _, destination := range commonDestinations(token, extra) {
		_, err := f.send(ctx, record{"token": destination, "notification": record{"title": title, "body": "Operator messaging configuration is working."}, "data": record{"operator_capability_test": "true"}})
		if err != nil {
			return err
		}
	}
	return nil
}

func commonDestinations(token, extra string) []string {
	if extra != "" && extra != token {
		return []string{token, extra}
	}
	return []string{token}
}
