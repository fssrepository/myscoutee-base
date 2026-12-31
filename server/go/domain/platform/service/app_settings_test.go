package service

import (
	"slices"
	"strings"
	"testing"

	mongoconfig "github.com/fssrepository/myscoutee-base/server/go/common/config/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestAdminAccessUsesOnlyTheLastSuccessfulSnapshot(t *testing.T) {
	ctx := t.Context()
	fixture := mt.New(t, mt.Rows("appSettings", bson.M{"adminEmails": bson.A{" Admin@Example.org ", "", "admin@example.org"}}),
		mt.Failure(), mt.Rows("appSettings", bson.M{"adminEmails": bson.A{"admin@example.org"}, "adminAccessEnabled": false}), mt.Rows("appSettings"))
	s := NewSettings(ctx, fixture.DB, &mongoconfig.Changes{})
	if !slices.Equal(s.AdminEmails(), []string{"admin@example.org"}) || fixture.Commands[0].Lookup("filter", "settingsKey").StringValue() != "global" {
		t.Fatal("global settings lookup")
	}
	s.AdminEmails()[0] = "other"
	if got := s.AdminEmailsAmong([]string{"other@example.org", "Admin@example.org", "Admin@example.org", "unknown"}); !slices.Equal(got, []string{"Admin@example.org"}) || len(fixture.Commands) != 1 {
		t.Fatal(got)
	}
	if next, err := s.refreshOnChange(ctx); !next.IsZero() || err == nil || !s.IsAdminEmail(" Admin@example.org ") {
		t.Fatal("failed refresh discarded settings")
	}
	if err := s.Refresh(ctx); err != nil || s.IsAdminEmail("admin@example.org") || len(s.AdminEmails()) != 1 {
		t.Fatal("disabled administrator access", err)
	}
	if err := s.Refresh(ctx); err != nil || len(s.AdminEmails()) != 0 {
		t.Fatal("stale administrators", err)
	}
}

func TestAdminUpdateRequiresSeedAndPublishesReturnedDocument(t *testing.T) {
	ctx := t.Context()
	f := mt.New(t, mt.Rows("appSettings"), mt.Value(nil), mt.Failure(), mt.Value(bson.M{"adminAccessEnabled": true, "adminEmails": bson.A{"saved@example.org"}}))
	s := NewSettings(ctx, f.DB, nil)
	for _, want := range []string{"application settings seed is missing", "storage unavailable"} {
		if got, err := s.UpdateAdminEmails(ctx, []string{"new@example.org"}); err == nil || !strings.Contains(err.Error(), want) || got != nil || s.IsAdminEmail("new@example.org") {
			t.Fatal(got, err)
		}
	}
	got, err := s.UpdateAdminEmails(ctx, []string{" New@Example.org ", "new@example.org", " "})
	if err != nil || !slices.Equal(got, []string{"saved@example.org"}) {
		t.Fatal(got, err)
	}
	got[0] = "other"
	if !s.IsAdminEmail("saved@example.org") {
		t.Fatal("caller mutated snapshot")
	}
	cmd := f.Commands[3]
	change := cmd.Lookup("update", "$set").Document()
	emails, err := change.Lookup("adminEmails").Array().Values()
	if !cmd.Lookup("new").Boolean() || cmd.Lookup("query", "settingsKey").StringValue() != "global" || !change.Lookup("adminAccessEnabled").Boolean() || change.Lookup("updatedDate").StringValue() == "" || err != nil || len(emails) != 1 || emails[0].StringValue() != "new@example.org" {
		t.Fatal(cmd)
	}
}

func TestBrandingProjectionAndMissingDeployment(t *testing.T) {
	f := mt.New(t, mt.Rows("deploymentConfigurations", bson.M{"branding": bson.M{"productName": " Sample ", "logoUrl": " /logo ", "revision": -2}}), mt.Rows("deploymentConfigurations"), mt.Failure())
	if b, err := Branding(t.Context(), f.DB); err != nil || b != (api.ResolvedDeploymentBranding{ProductName: "Sample", LogoURL: "/logo"}) || f.Commands[0].Lookup("projection", "branding").AsInt64() != 1 {
		t.Fatal(b, err)
	}
	if b, err := Branding(t.Context(), f.DB); err != nil || b != (api.ResolvedDeploymentBranding{}) {
		t.Fatal(b, err)
	}
	if b, err := Branding(t.Context(), f.DB); err == nil || b != (api.ResolvedDeploymentBranding{}) {
		t.Fatal("stale branding", b, err)
	}
}
