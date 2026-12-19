package transport

import (
	"regexp"
	"strings"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
)

const (
	Devices          = "/_internal/v1/accounts/devices"
	Register         = Devices + "/register"
	Remove           = Devices + "/remove"
	DeviceAudience   = "accounts:account-devices"
	MediaAudience    = "accounts:media-sessions"
	MediaSessions    = "/_internal/v1/accounts/media-sessions"
	Accepts          = MediaSessions + "/accepts"
	Current          = MediaSessions + "/current"
	Replace          = MediaSessions + "/replace"
	Delegation       = "/_internal/v1/accounts/actor-delegation"
	Derive           = "accounts:actor-delegation:derive"
	MaxDeviceRequest = 32768
	MaxRequest       = 16384
	MaxResponse      = 16384
)

var digest = regexp.MustCompile(`^[a-f0-9]{64}$`)
var operationPath = regexp.MustCompile(`^/_internal/v1/[a-z0-9/_-]{1,256}$`)

func id(s string) bool { return strings.TrimSpace(s) != "" && util.Length(s) <= 512 }

type Device struct {
	UserID        string `json:"userId"`
	DeviceID      string `json:"deviceId"`
	FirebaseToken string `json:"firebaseToken"`
	Platform      string `json:"platform,omitempty"`
	Enabled       *bool  `json:"enabled,omitempty"`
}

func (v Device) Valid() bool {
	return id(v.UserID) && util.Length(v.DeviceID) <= 512 && util.Length(v.FirebaseToken) <= 8192 && (strings.TrimSpace(v.DeviceID) != "" || strings.TrimSpace(v.FirebaseToken) != "")
}

type MediaRequest struct {
	UserID    string `json:"userId"`
	SessionID string `json:"sessionId,omitempty"`
	TokenHash string `json:"tokenHash,omitempty"`
}

func (v MediaRequest) Valid(path string) bool {
	if !id(v.UserID) {
		return false
	}
	switch path {
	case Accepts:
		return digest.MatchString(v.TokenHash)
	case Current:
		return id(v.SessionID)
	case Replace:
		return id(v.SessionID) && digest.MatchString(v.TokenHash)
	}
	return false
}

type Token struct {
	Found *bool   `json:"found"`
	Hash  *string `json:"hash,omitempty"`
}

func (v Token) Valid() bool {
	return v.Found != nil && (v.Hash == nil || *v.Found && digest.MatchString(*v.Hash))
}

type Operation struct {
	Audience string `json:"audience"`
	Method   string `json:"method"`
	Path     string `json:"path"`
}

func (op Operation) Valid() bool {
	return strings.TrimSpace(op.Audience) != "" && util.Length(op.Audience) <= 256 && op.Method == "POST" && operationPath.MatchString(op.Path)
}

type DelegationRequest struct {
	Parent     *string   `json:"parent"`
	Operation  Operation `json:"operation"`
	BodyDigest string    `json:"bodyDigest"`
}

func (r DelegationRequest) Valid() bool {
	return r.Parent != nil && util.Length(*r.Parent) <= 8192 && r.Operation.Valid() && digest.MatchString(r.BodyDigest)
}

func (DelegationRequest) String() string { return "DelegationRequest[redacted]" }

type ClientPolicy struct {
	Token      string      `json:"token"`
	Audiences  []string    `json:"audiences"`
	Operations []Operation `json:"operations"`
}

var credential = regexp.MustCompile(`^[A-Za-z0-9_-]{43,128}$`)

func (p ClientPolicy) Valid() bool {
	if !credential.MatchString(p.Token) || len(p.Audiences) == 0 || len(p.Audiences) > 512 || len(p.Operations) > 512 {
		return false
	}
	for _, a := range p.Audiences {
		if strings.TrimSpace(a) == "" || util.Length(a) > 256 {
			return false
		}
	}
	for _, op := range p.Operations {
		if !op.Valid() {
			return false
		}
	}
	return true
}

func (ClientPolicy) String() string { return "ClientPolicy[redacted]" }
