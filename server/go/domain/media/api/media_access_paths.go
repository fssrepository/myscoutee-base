package api

import (
	"net/url"
	"regexp"
	"strings"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
)

var invalidSegment = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)

func StorageSegment(s string) string {
	return strings.Trim(invalidSegment.ReplaceAllString(strings.TrimSpace(s), "-"), "-")
}

func ValidKey(key string) bool {
	if strings.TrimSpace(key) == "" || util.Length(key) > 2048 || strings.IndexFunc(key, func(r rune) bool { return r < 32 || r == 127 || r == '\\' }) >= 0 {
		return false
	}
	for part := range strings.SplitSeq(key, "/") {
		if part == "" || part == "." || part == ".." {
			return false
		}
	}
	return true
}

func PublicKey(key string) bool {
	if !ValidKey(key) {
		return false
	}
	for _, prefix := range []string{"public/demo/", "public/branding/", "images/demo-profiles/", "images/demo-assets/", "images/demo-events/", "images/system/", "payment-cards/", "seeded-help/"} {
		if strings.HasPrefix(key, prefix) {
			return true
		}
	}
	return false
}

func OwnedImageReference(ref, owner string) bool {
	if !strings.HasPrefix(ref, "/media/") && !strings.HasPrefix(ref, "/api/media/") {
		return true
	}
	u, err := url.Parse(ref)
	if err != nil || !strings.HasPrefix(u.RawQuery, "key=") || strings.Contains(u.RawQuery, "&") {
		return false
	}
	k, err := url.QueryUnescape(u.RawQuery[4:])
	if err != nil || !ValidKey(k) {
		return false
	}
	if PublicKey(k) {
		return true
	}
	parts := strings.Split(strings.TrimPrefix(k, "private/"), "/")
	return len(parts) >= 4 && parts[0] == "images" && parts[1] == StorageSegment(owner)
}

func ExtractKey(value string) string {
	s := strings.TrimSpace(value)
	if !strings.Contains(s, "/media/public") && !strings.Contains(s, "/media/private") {
		if strings.Contains(s, "/") {
			return ""
		}
		return s
	}
	_, encoded, ok := strings.Cut(s, "key=")
	if !ok {
		return ""
	}
	encoded, _, _ = strings.Cut(encoded, "&")
	key, _ := url.QueryUnescape(encoded)
	return key
}

func ImageGroup(key string) string {
	k := strings.TrimSpace(key)
	if !ValidKey(k) || !(strings.HasPrefix(k, "images/") || strings.HasPrefix(k, "private/images/") || strings.HasPrefix(k, "public/demo/images/") || strings.HasPrefix(k, "public/branding/images/")) {
		return ""
	}
	i := strings.LastIndexByte(k, '/')
	switch k[i+1:] {
	case "original", "small.webp", "medium.webp", "large.webp":
		return k[:i]
	}
	return ""
}

func ManagedImageSetGroupKey(ref string) string { return ImageGroup(ExtractKey(ref)) }

func EncodedKey(key string) string {
	return strings.NewReplacer("%2F", "/", "+", "%20").Replace(url.QueryEscape(key))
}
