package api

import (
	"context"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/dto"
)

func TestSessionCredentialsAndSocketPaths(t *testing.T) {
	if IsLoginRequest(nil) || BearerToken(nil) != "" {
		t.Fatal("missing request")
	}
	for _, tc := range []struct {
		path, header, token string
		login               bool
	}{
		{"/auth/session/login?token=ignored", "", "", true},
		{"/api/auth/session/login", "bEaReR  member ", "member", true},
		{"/auth/me?token=ignored", "Basic other", "", false},
		{"/api/admin/notifications/ws?token=admin", "", "admin", false},
		{"/activities/chats/ws?token=chat", "", "chat", false},
		{"/activities/chats/ws?token=chat", "Bearer owner", "owner", false},
	} {
		r := httptest.NewRequest("GET", tc.path, nil)
		r.Header.Set("Authorization", tc.header)
		if IsLoginRequest(r) != tc.login || BearerToken(r) != tc.token {
			t.Error(tc.path)
		}
	}
}

func TestSelectedProfileUsesResolvedUser(t *testing.T) {
	unavailable := errors.New("unavailable")
	identity := &dto.ProfileIdentityDTO{UserID: "selected"}
	for _, tc := range []struct {
		value *dto.ProfileIdentityDTO
		err   error
		want  string
	}{{identity, nil, "selected"}, {nil, nil, ""}, {identity, unavailable, ""}} {
		resolve := SelectedProfile(func(_ context.Context, requested string) (*dto.ProfileIdentityDTO, error) {
			if requested != "requested" {
				t.Fatal(requested)
			}
			return tc.value, tc.err
		})
		if user, err := resolve.ResolveSelectedUserID(t.Context(), "requested"); user != tc.want || err != tc.err {
			t.Error(user, err)
		}
	}
}

func TestHostConfidenceKeepsMissingEvidenceDistinctFromZero(t *testing.T) {
	p := ScoringProfile{}
	if p.HostConfidenceFacts() != nil {
		t.Fatal("missing impressions")
	}
	p.Impressions = &UserImpressionsRecord{Member: &UserImpressionsSectionRecord{}}
	if p.HostConfidenceFacts() != nil {
		t.Fatal("member impressions cannot replace host facts")
	}
	host := &UserImpressionsSectionRecord{AverageRating: new(4.5), PeopleMet: new(int32(10)), TotalEvents: new(int32(3)), RepeatCount: new(int32(2))}
	p.Impressions.Host = host
	if got := p.HostConfidenceFacts(); got == nil || got.TraitEvidenceCounts != nil {
		t.Fatal(got)
	}
	host.PersonalityTraits = []*UserPersonalityTraitRecord{nil, {EvidenceCount: new(int32(0))}, {EvidenceCount: new(int32(5))}}
	got := p.HostConfidenceFacts()
	if *got.AverageRating != 4.5 || *got.PeopleMet != 10 || *got.TotalEvents != 3 || *got.RepeatCount != 2 || len(got.TraitEvidenceCounts) != 3 || got.TraitEvidenceCounts[0] != nil || *got.TraitEvidenceCounts[1] != 0 || *got.TraitEvidenceCounts[2] != 5 {
		t.Fatal(got)
	}
}

func TestPushDestinationRequiresOneUnprefixedToken(t *testing.T) {
	for _, tc := range []struct{ firebase, huawei, platform, address, provider string }{
		{" token ", "", IOSPlatform, "ios:token", "FIREBASE"},
		{"token", "", "android", "token", "FIREBASE"},
		{"", " token ", HuaweiPlatform, "hms:token", "HUAWEI"},
		{"", "", IOSPlatform, "", "FIREBASE"},
	} {
		d, err := Destination(tc.firebase, tc.huawei)
		if err != nil || d.DeliveryAddress(tc.platform) != tc.address || d.String() != tc.provider {
			t.Error(tc.platform, d, err)
		}
	}
	for _, v := range [][2]string{{"a", "b"}, {"ios:a", ""}, {"hms:a", ""}, {"", strings.Repeat("x", 8189)}} {
		if _, err := Destination(v[0], v[1]); !errors.Is(err, ErrDestination) {
			t.Error(err)
		}
	}
}
