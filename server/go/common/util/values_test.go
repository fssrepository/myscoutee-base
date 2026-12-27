package util

import (
	"slices"
	"testing"
)

func TestProfileNamesAndStableParticipantOrder(t *testing.T) {
	values := []string{"  ", " alex ", "tess", "alex", "Alex", ""}
	if got := DistinctIDs(values); !slices.Equal(got, []string{"alex", "tess", "Alex"}) {
		t.Fatal(got)
	}
	if got := TrimmedStrings(values); !slices.Equal(got, []string{"alex", "tess", "alex", "Alex"}) {
		t.Fatal(got)
	}
	if FirstNonBlank(values...) != "alex" || FirstNonBlank("", "   ") != "" {
		t.Fatal("fallback name")
	}
	if Initials("  ákos  élő test ") != "ÁÉ" || Initials("Zoë") != "Z" || Initials(" ") != "" {
		t.Fatal("Unicode initials")
	}
	if Length("x🌍") != 3 || Length("á") != 1 {
		t.Fatal("UTF-16 length")
	}
}

func TestPersistedJavaIdentifiers(t *testing.T) {
	if JavaStringHash("abc") != 96354 || JavaStringHash("😀") != 1772899 {
		t.Fatal("UTF-16 identifier mismatch")
	}
	if NameUUID("test") != "098f6bcd-4621-3373-8ade-4e832627b4f6" || ReceiptID("test") != "098f6bcd4621d373cade4e832627b4f6" {
		t.Fatal("legacy IDs changed")
	}
	id := UUID()
	if len(id) != 36 || id[14] != '4' || !slices.Contains([]byte("89ab"), id[19]) || UUID() == id {
		t.Fatal("require a unique v4 ID")
	}
}
