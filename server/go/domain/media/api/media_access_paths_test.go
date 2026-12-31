package api

import (
	"strings"
	"testing"
)

func TestManagedImageReferences(t *testing.T) {
	for _, prefix := range []string{"images/", "private/images/", "public/demo/images/", "public/branding/images/"} {
		group := prefix + "owner/entity/upload"
		for _, name := range []string{"original", "small.webp", "medium.webp", "large.webp"} {
			key := group + "/" + name
			ref := "/api/media/public?key=" + strings.ReplaceAll(key, "/", "%2F") + "&unused=true"
			if got := ManagedImageSetGroupKey(ref); got != group {
				t.Errorf("%q grouped as %q", ref, got)
			}
		}
	}
	for _, ref := range []string{"https://outside.invalid/image.webp", "/media/public", "/media/private?key=%broken", "/media/public?key=private/images/../original", "/media/private?key=private/audio/owner/original", "/media/public?key=images//original", "/media/public?key=images/owner/icon.png"} {
		if group := ManagedImageSetGroupKey(ref); group != "" {
			t.Errorf("unexpected group %q for %q", group, ref)
		}
	}
}

func TestImageReferenceOwner(t *testing.T) {
	if StorageSegment(strings.Repeat("-", 100000)) != "" || StorageSegment(" --owner / name-- ") != "owner-name" {
		t.Fatal("unstable owner segment")
	}
	for _, tc := range []struct {
		ref     string
		allowed bool
	}{
		{"/api/media/private?key=private/images/owner-name/upload/original", true},
		{"/media/private?key=images%2Fowner-name%2Fupload%2Fsmall.webp", true},
		{"/media/public?key=seeded-help/icon.svg", true},
		{"/media/public?key=seeded-help-private/icon.svg", false},
		{"/media/private?key=private/images/other/upload/large.webp", false},
		{"/media/private?key=private/audio/owner-name/upload/file", false},
		{"/media/private?key=images/owner-name", false},
		{"/media/public?key=seeded-help/a&key=private/images/other/upload/original", false},
		{"/media/public?key=seeded-help/%2e%2e/image", false},
		{"/media/public?key=%broken", false},
		{"/media/public?other=image", false},
	} {
		if got := OwnedImageReference(tc.ref, "owner / name"); got != tc.allowed {
			t.Errorf("%s owner check = %t", tc.ref, got)
		}
	}
}

func TestPublicMediaKeyBoundaries(t *testing.T) {
	for _, key := range []string{"seeded-help/../file", "seeded-help/./file", "seeded-help//file", "seeded-help/", "seeded-help/..\\file", "seeded-help/file\n", "seeded-help/file\x7f", strings.Repeat("x", 2049)} {
		if ValidKey(key) || PublicKey(key) {
			t.Errorf("accepted invalid key %q", key)
		}
	}
	if !ValidKey(strings.Repeat("x", 2048)) || !PublicKey("images/demo-profiles/user/small.webp") || PublicKey("images/user/slot/large.webp") {
		t.Fatal("wrong media key classification")
	}
}

func TestNonManagedAndMalformedReferences(t *testing.T) {
	if !OwnedImageReference("https://example.test/other", "u") || OwnedImageReference("/api/media/%zz?key=x", "u") {
		t.Fatal("reference ownership")
	}
}

func TestEncodedObjectKeyAndPlainKey(t *testing.T) {
	if EncodedKey("a/b c") != "a/b%20c" || ExtractKey(" plain ") != "plain" {
		t.Fatal("object key normalization")
	}
}
