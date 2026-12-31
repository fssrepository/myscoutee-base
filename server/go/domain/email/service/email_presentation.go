package service

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"

	"github.com/fssrepository/myscoutee-base/server/go/domain/email/api"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
)

const layoutTemplate = `<!doctype html><html><body style="margin:0;background:#f1f5fa;color:#203651;font-family:Arial,sans-serif">
<table role="presentation" width="100%%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%%" cellpadding="0" cellspacing="0" style="max-width:680px;background:white;border:1px solid #d9e3f0;border-radius:18px;overflow:hidden">
<tr><td style="padding:24px 28px;background:#f5f8fc;border-bottom:1px solid #d9e3f0"><img src="%s" width="64" height="64" alt="%s" style="display:block;object-fit:contain"><h2 style="margin:14px 0 0;font-size:22px">%s</h2></td></tr>
<tr><td style="padding:24px 28px;font-size:16px">%s</td></tr>
<tr><td style="padding:20px 28px;background:#f5f8fc;border-top:1px solid #d9e3f0;color:#53667d;font-size:13px;line-height:1.7">
<div>%s: %s</div><a href="%s" style="color:#285f9d">%s</a><br><a href="https://myscoutee.com" style="color:#285f9d">MyScoutee</a>
</td></tr></table></td></tr></table></body></html>
`

var htmlBody = regexp.MustCompile("(?is)<body[^>]*>(.*?)</body>")

func Escape(s string) string { return escapeHTML.Replace(s) }

func (s Subscriptions) LogoURL(ctx context.Context, raw string) (string, error) {
	base, err := s.PublicURL(ctx)
	if err != nil {
		return "", err
	}
	return resolveLogo(base, raw)
}

func resolveLogo(base, raw string) (string, error) {
	origin, err := url.Parse(base + "/")
	if err != nil {
		return "", err
	}
	logo, err := origin.Parse(raw)
	if err != nil || (logo.Scheme != "https" && logo.Scheme != "http") {
		return "", errors.New("invalid email logo URL")
	}
	return logo.String(), nil
}

func (d Delivery) decorate(ctx context.Context, q api.EmailSendRequest, link string) (api.EmailSendRequest, error) {
	brand, err := platform.Branding(ctx, d.DB)
	if err != nil {
		return q, err
	}
	logo, err := d.Subscriptions.LogoURL(ctx, brand.LogoURL)
	if err != nil {
		return q, err
	}
	labels := d.Labels.Bundle(q.Metadata["locale"], "en", "").Data
	if strings.TrimSpace(q.FromName) == "" {
		q.FromName = brand.ProductName
	}
	sender := q.FromName + " <" + q.FromEmail + ">"
	body := q.HTMLBody
	if strings.TrimSpace(body) == "" {
		body = `<div style="white-space:pre-wrap;line-height:1.7">` + Escape(q.TextBody) + "</div>"
	} else if match := htmlBody.FindStringSubmatch(body); match != nil {
		body = match[1]
	}
	q.HTMLBody = fmt.Sprintf(layoutTemplate, Escape(logo), Escape(brand.ProductName), Escape(q.Subject), body, Escape(labels["email.sender"]), Escape(sender), Escape(link), Escape(labels["email.unsubscribe.action"]))
	q.TextBody = brand.ProductName + "\n\n" + q.TextBody + "\n\n" + labels["email.sender"] + ": " + sender + "\n" + labels["email.unsubscribe.action"] + ": " + link + "\nhttps://myscoutee.com\n"
	return q, nil
}
