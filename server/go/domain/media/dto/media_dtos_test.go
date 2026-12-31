package dto

import (
	"strings"
	"testing"
)

func TestImageDetailsOnlyIncludeRequestedImages(t *testing.T) {
	urls := []string{"missing", "image"}
	input := map[string]ImageDetailsDTO{"other": {}, "image": {Location: " Paris ", Caption: "  day  one\n here "}}
	got, err := NormalizeImageDetails(input, urls)
	if err != nil || len(got) != 1 || got["image"].Location != "Paris" || got["image"].Caption != "day one here" || input["image"].Location != " Paris " {
		t.Fatal(got, err)
	}
	for _, bad := range []ImageDetailsDTO{{Caption: strings.Repeat("x", 41)}, {Location: strings.Repeat("a", 241)}} {
		input["image"] = bad
		if got, err := NormalizeImageDetails(input, urls); err == nil || got != nil {
			t.Fatal(got, err)
		}
	}
}
