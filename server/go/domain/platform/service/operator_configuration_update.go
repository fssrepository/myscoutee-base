package service

import (
	"math"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"go.mongodb.org/mongo-driver/v2/bson"
)

type ConfigurationUpdate struct {
	Admins   []string             `json:"adminEmails"`
	Links    []map[string]*string `json:"socialLinks"`
	Branding *struct {
		Name  string  `json:"productName"`
		Index int32   `json:"logoCharacterIndex"`
		Logo  *string `json:"logoUrl"`
		Home  string  `json:"homeLabel"`
	} `json:"branding"`
	Contact     map[string]string  `json:"privacyContact"`
	Integration map[string]string  `json:"integration"`
	Payment     map[string]*string `json:"payment"`
	Firebase    map[string]*string `json:"firebase"`
}

var adminEmail = regexp.MustCompile("^[^\\s@]+@[^\\s@]+$")
var contactEmail = regexp.MustCompile("^[^\\s@]+@[^\\s@][^\\s@.]*\\.[^\\s@]+$")
var authHostname = regexp.MustCompile("^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\\.?$")

func publicText(value string, max int) bool {
	return util.Length(value) <= max && strings.IndexFunc(strings.TrimSpace(value), unicode.IsControl) < 0
}

func validLogo(s string) bool {
	if s == "" || s == "assets/logo/heart.webp" || s == "assets/logo/heart.png" {
		return true
	}
	u, err := url.Parse(s)
	if err != nil || !strings.HasPrefix(s, "/media/public?") || strings.ContainsAny(s, " #\\") {
		return false
	}
	for _, part := range strings.Split(u.RawQuery, "&") {
		if strings.HasPrefix(part, "key=") && len(part) > 4 {
			return true
		}
	}
	return false
}

func baseURL(value string) (string, bool) {
	raw := strings.TrimSpace(value)
	if raw == "" {
		return "", true
	}
	u, err := url.Parse(raw)
	if err != nil || util.Length(value) > 2048 || strings.ContainsAny(raw, "?# \\") || u.Hostname() == "" || u.User != nil || strings.Contains(u.Path, "..") {
		return "", false
	}
	local := slices.Contains([]string{"localhost", "127.0.0.1", "::1"}, strings.ToLower(u.Hostname()))
	return strings.TrimRight(raw, "/"), u.Scheme == "https" || local && u.Scheme == "http"
}

func (u ConfigurationUpdate) Normalize() (admins []string, links bson.A, valid bool) {
	if u.Admins == nil || len(u.Admins) > 32 || u.Links == nil || len(u.Links) > 12 || u.Branding == nil {
		return
	}
	admins = []string{}
	for _, v := range u.Admins {
		email := strings.ToLower(strings.TrimSpace(v))
		if util.Length(v) > 254 || !adminEmail.MatchString(email) {
			return
		}
		if !slices.Contains(admins, email) {
			admins = append(admins, email)
		}
	}
	links = bson.A{}
	seen := map[[5]string]bool{}
	urls := map[string]bool{}
	for _, link := range u.Links {
		var item [5]string
		row := bson.M{}
		for i, key := range []string{"provider", "label", "url", "icon", "handle"} {
			if s := link[key]; s != nil {
				if !publicText(*s, []int{32, 80, 2048, 64, 80}[i]) {
					return
				}
				item[i] = strings.TrimSpace(*s)
			}
			if i == 0 {
				item[i] = strings.ToLower(item[i])
			}
			if item[i] == "" {
				if i < 3 {
					return
				}
				row[key] = nil
			} else {
				row[key] = item[i]
			}
		}
		if seen[item] {
			continue
		}
		seen[item] = true
		uri, err := url.Parse(item[2])
		if err != nil || len(item[2]) < len("https://")+len(uri.Host) || uri.Scheme != "https" || uri.User != nil || uri.Hostname() == "" || strings.ContainsAny(item[2], " \\") {
			return
		}
		key := strings.TrimSuffix(strings.ToLower(uri.Host), ":443") + item[2][len("https://")+len(uri.Host):]
		if urls[key] {
			return
		}
		urls[key] = true
		links = append(links, row)
	}
	valid = true
	return
}

func (u ConfigurationUpdate) Apply(row bson.M, providers []bson.M, demo bool, exchange func(string, bool) bool) int {
	b := u.Branding
	name := strings.TrimSpace(b.Name)
	if name == "" || !publicText(b.Name, 80) || b.Index < -1 || int(b.Index) >= utf8.RuneCountInString(name) || b.Logo == nil ||
		util.Length(b.Home) > 120 || util.Length(*b.Logo) > 2048 || !validLogo(strings.TrimSpace(*b.Logo)) {
		return 400
	}
	brand := row["branding"].(bson.M)
	current := firebaseNumber(brand["revision"])
	if current == math.MaxInt64 {
		return 409
	}
	brand["productName"], brand["logoCharacterIndex"], brand["logoUrl"], brand["revision"] = name, b.Index, strings.TrimSpace(*b.Logo), current+1
	if u.Contact != nil {
		owner, mail := u.Contact["dataControllerName"], u.Contact["privacyContactEmail"]
		if !publicText(owner, 160) || !publicText(mail, 254) {
			return 400
		}
		owner, mail = strings.TrimSpace(owner), strings.ToLower(strings.TrimSpace(mail))
		if (owner == "") != (mail == "") || mail != "" && !contactEmail.MatchString(mail) {
			return 400
		}
		row["privacyContact"] = bson.M{"dataControllerName": owner, "privacyContactEmail": mail}
	}
	if u.Integration != nil {
		value, ok := baseURL(u.Integration["publicBaseUrl"])
		if !ok {
			return 400
		}
		row["integration"] = bson.M{"publicBaseUrl": value}
	}
	if providers != nil && u.Payment != nil {
		if status := u.applyPayment(row["payment"].(bson.M), providers, demo, exchange); status != 200 {
			return status
		}
	}
	if u.Firebase != nil {
		return u.applyFirebase(row["firebase"].(bson.M))
	}
	return 200
}

func (u ConfigurationUpdate) applyFirebase(f bson.M) int {
	web, _ := f["publicClient"].(bson.M)
	if web == nil {
		web = bson.M{}
		f["publicClient"] = web
	}
	changed := false
	for field, limit := range map[string]int{"projectId": 160, "apiKey": 256, "authDomain": 253, "storageBucket": 512, "messagingSenderId": 64, "appId": 256, "measurementId": 64, "vapidKey": 512} {
		p := u.Firebase[field]
		if p == nil {
			continue
		}
		if !publicText(*p, limit) {
			return 400
		}
		value := strings.TrimSpace(*p)
		if field == "authDomain" && value != "" {
			if !authHostname.MatchString(value) {
				return 400
			}
			value = strings.ToLower(value)
		}
		dst := web
		if field == "projectId" {
			dst = f
		}
		changed = changed || dst[field] != value
		dst[field] = value
	}
	for _, kind := range []string{"authentication", "messaging"} {
		p := u.Firebase[kind+"Credential"]
		if p == nil {
			continue
		}
		if util.Length(*p) > 65536 {
			return 400
		}
		if plain := strings.TrimSpace(*p); plain != "" {
			enc, err := (DeploymentSecrets{}).Encrypt("firebase-"+kind+"-credential", plain)
			if err != nil {
				return 503
			}
			f[kind+"CredentialEnvelope"] = enc
			changed = true
		}
	}
	if changed {
		current := firebaseNumber(f["revision"])
		if current == math.MaxInt64 {
			return 409
		}
		f["revision"], f["active"] = current+1, false
		for _, field := range strings.Fields("authenticationTestedAt authenticationTestedRevision messagingTestedAt messagingTestedRevision activatedAt") {
			f[field] = nil
		}
	}
	return 200
}

func (u ConfigurationUpdate) applyPayment(payment bson.M, providers []bson.M, demo bool, exchange func(string, bool) bool) int {
	for field, max := range map[string]int{"providerId": 64, "publicBaseUrl": 2048, "merchantAccount": 254, "credential": 16384, "exchangeRateUrl": 2048} {
		if value := u.Payment[field]; value != nil && util.Length(*value) > max {
			return 400
		}
	}
	read := func(field, fallback string) string {
		if value := u.Payment[field]; value != nil {
			return strings.TrimSpace(*value)
		}
		return fallback
	}
	if u.Payment["exchangeRateUrl"] != nil {
		value := read("exchangeRateUrl", "")
		if !exchange(value, demo) {
			return 400
		}
		payment["exchangeRateUrl"] = value
	}
	id := strings.ToLower(read("providerId", ""))
	if id != "" && !slices.ContainsFunc(providers, func(p bson.M) bool { return p["id"] == id }) {
		return 400
	}
	changed := strings.ToLower(firebaseText(payment, "providerId")) != id
	plain := read("credential", "")
	base := firebaseText(payment, "publicBaseUrl")
	if u.Payment["publicBaseUrl"] != nil {
		var ok bool
		base, ok = baseURL(read("publicBaseUrl", ""))
		if !ok {
			return 400
		}
	}
	merchant := read("merchantAccount", firebaseText(payment, "merchantAccount"))
	if id == "barion" && merchant != "" && !contactEmail.MatchString(merchant) || id == "" && plain != "" {
		return 400
	}
	if id != "" && (plain != "" || !changed && payment["credentialEnvelope"] != nil) && (base == "" || id == "barion" && merchant == "") {
		return 400
	}
	if id == "" {
		for _, key := range strings.Fields("providerId publicBaseUrl merchantAccount credentialEnvelope credentialMask") {
			payment[key] = nil
		}
		return 200
	}
	payment["providerId"], payment["publicBaseUrl"], payment["merchantAccount"] = id, base, merchant
	if plain != "" {
		encrypted, err := (DeploymentSecrets{}).Encrypt("payment-credential/"+id, plain)
		if err != nil {
			return 503
		}
		runes := []rune(plain)
		mask := "••••"
		if len(runes) > 4 {
			mask += string(runes[len(runes)-4:])
		}
		payment["credentialEnvelope"], payment["credentialMask"] = encrypted, mask
	} else if changed {
		payment["credentialEnvelope"], payment["credentialMask"] = nil, nil
	}
	return 200
}
