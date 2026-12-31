package transport

import (
	"strings"
	"testing"
)

func TestAccountCommandLimits(t *testing.T) {
	long := strings.Repeat("ü", 513)
	hash := bodyDigest([]byte("cookie"))
	for _, tc := range []struct {
		path string
		q    MediaRequest
		want bool
	}{
		{Accepts, MediaRequest{"u", "", hash}, true},
		{Accepts, MediaRequest{"u", "", "invalid"}, false},
		{Current, MediaRequest{"u", "s", ""}, true},
		{Current, MediaRequest{"u", long, ""}, false},
		{Replace, MediaRequest{"u", "s", hash}, true},
		{Replace, MediaRequest{"u", "", hash}, false},
		{Replace, MediaRequest{"u", "s", ""}, false},
		{Replace, MediaRequest{"", "s", hash}, false},
		{Remove, MediaRequest{"u", "s", hash}, false},
	} {
		if tc.q.Valid(tc.path) != tc.want {
			t.Errorf("media request %s want %t", tc.path, tc.want)
		}
	}
	for _, tc := range []struct {
		v    Token
		want bool
	}{
		{Token{}, false}, {Token{new(false), nil}, true}, {Token{new(true), nil}, true},
		{Token{new(false), &hash}, false}, {Token{new(true), &hash}, true}, {Token{new(true), new("bad")}, false},
	} {
		if tc.v.Valid() != tc.want {
			t.Errorf("token want %t", tc.want)
		}
	}
	for _, tc := range []struct {
		v    Device
		want bool
	}{
		{Device{UserID: "u", DeviceID: "phone"}, true}, {Device{UserID: "u", FirebaseToken: strings.Repeat("t", 8192)}, true},
		{Device{UserID: "u", DeviceID: " ", FirebaseToken: " "}, false}, {Device{UserID: long, DeviceID: "phone"}, false},
		{Device{UserID: "u", DeviceID: long}, false}, {Device{UserID: "u", FirebaseToken: strings.Repeat("t", 8193)}, false},
	} {
		if tc.v.Valid() != tc.want {
			t.Errorf("device want %t", tc.want)
		}
	}
}

func TestDelegationPolicyRequiresBoundOperations(t *testing.T) {
	op := deviceOperation(Register)
	parent := strings.Repeat("p", 8192)
	hash := bodyDigest(nil)
	token := strings.Repeat("t", 43)
	valid := ClientPolicy{token, []string{"chat"}, []Operation{op}}
	if !valid.Valid() || !(DelegationRequest{&parent, op, hash}).Valid() {
		t.Fatal("valid policy or request rejected")
	}
	for _, p := range []ClientPolicy{
		{"short", valid.Audiences, nil}, {token, nil, nil}, {token, make([]string, 513), nil},
		{token, valid.Audiences, make([]Operation, 513)}, {token, []string{" "}, nil},
		{token, []string{strings.Repeat("a", 257)}, nil}, {token, valid.Audiences, []Operation{{}}},
	} {
		if p.Valid() {
			t.Error("accepted invalid client policy")
		}
	}
	for _, q := range []DelegationRequest{
		{nil, op, hash}, {new(parent + "p"), op, hash}, {&parent, op, "bad"},
		{&parent, Operation{"", "POST", Register}, hash}, {&parent, Operation{strings.Repeat("a", 257), "POST", Register}, hash},
		{&parent, Operation{DeviceAudience, "GET", Register}, hash}, {&parent, Operation{DeviceAudience, "POST", "/public"}, hash},
	} {
		if q.Valid() {
			t.Error("accepted invalid delegation")
		}
	}
	if valid.String() != "ClientPolicy[redacted]" || (DelegationRequest{&parent, op, hash}).String() != "DelegationRequest[redacted]" || (Claims{Subject: "member"}).String() != "Claims[redacted]" {
		t.Fatal("delegation details must stay private")
	}
}
