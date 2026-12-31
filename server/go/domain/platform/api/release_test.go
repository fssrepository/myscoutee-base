package api

import (
	"strings"
	"testing"
)

func TestReleaseIdentifiers(t *testing.T) {
	const digest = "ba7816bf8f01cfea414140de5dae2223"
	if SigningKeyID([]byte("abc")) != "pkey_"+digest {
		t.Fatal("wrong public key fingerprint")
	}
	for _, suffix := range []string{digest, digest[:31], digest + "0", strings.ToUpper(digest), digest + "\n"} {
		valid := suffix == digest
		if ValidAnnouncementID("ann_"+suffix) != valid || ValidSigningKeyID("pkey_"+suffix) != valid ||
			ValidAnnouncementID("pkey_"+suffix) || ValidSigningKeyID("ann_"+suffix) {
			t.Errorf("unexpected ID validation for %q", suffix)
		}
	}
}

func TestUpdateManifestSignedFields(t *testing.T) {
	m := UpdateManifest{ManifestVersion: "1", ReleaseVersion: "2.0.0", Channel: "stable", PublishedAt: "now", MinimumCompatibleVersion: "1.0.0", MaximumCompatibleVersion: "1.9.9", ArtifactURL: "artifact", ArtifactSha256: "hash", PackageSigningKeyID: "key", PackageSignature: "signature", ReleaseNotesURL: "notes", Status: "published", SupersedesVersion: "old", SupersededByVersion: "new", RevocationReason: "reason"}
	if _, err := m.ReleasePackage(); err == nil {
		t.Fatal("missing artifact size")
	}
	if _, err := m.Canonical(); err == nil {
		t.Fatal("missing artifact size")
	}
	m.ArtifactSizeBytes = new(int64(42))
	if _, err := m.Canonical(); err == nil {
		t.Fatal("missing downtime")
	}
	m.ExpectedDowntimeSeconds = new(int64(0))
	for _, backup := range []*bool{nil, new(false), new(true)} {
		m.BackupRequired = backup
		flag := "false"
		if backup != nil && *backup {
			flag = "true"
		}
		want := "myscoutee-registry-update-manifest-v1\n1\n2.0.0\nstable\nnow\n1.0.0\n1.9.9\nartifact\n42\nhash\nkey\nsignature\nnotes\n" + flag + "\n0\npublished\nold\nnew\nreason\n"
		if got, err := m.Canonical(); err != nil || string(got) != want {
			t.Fatalf("manifest %q, %v", got, err)
		}
		if got, err := m.ReleasePackage(); err != nil || string(got) != "myscoutee-release-package-v1\n2.0.0\nstable\n42\nhash\n" {
			t.Fatalf("package %q, %v", got, err)
		}
	}
	m.Channel = "stable\nnext"
	if _, err := m.Canonical(); err == nil {
		t.Fatal("accepted additional manifest field")
	}
	if _, err := m.ReleasePackage(); err == nil {
		t.Fatal("accepted additional package field")
	}
}

func TestReleaseVersionPrecedence(t *testing.T) {
	for _, raw := range []string{"1", "123.4", "1.2.03", "v1.2.3", "1.2.18446744073709551616", "1.2.3+" + strings.Repeat("x", 123)} {
		if _, err := ParseVersion(raw); err == nil {
			t.Errorf("accepted %q", raw)
		}
	}
	stable, err := ParseVersion("1.2.3")
	if err != nil {
		t.Fatal(err)
	}
	for raw, want := range map[string]int{"1.2.3-rc.2+build": -1, "1.2.3+build": 0, "1.2.10": 1} {
		if got, err := ParseVersion(raw); err != nil || got.Compare(stable) != want {
			t.Errorf("version %s: %v, %v", raw, got, err)
		}
	}
}

func TestEmailSecretPurposes(t *testing.T) {
	if Provider.AAD() != "operator-email-provider" || Unsubscribe.AAD() != "email-unsubscribe-v1" || EmailPurpose("other").AAD() != "" {
		t.Fatal("unexpected email secret purpose")
	}
}
