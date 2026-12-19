package util

import (
	"crypto/md5"
	"crypto/rand"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

func Length(s string) int { return len(utf16.Encode([]rune(s))) }
func FirstNonBlank(values ...string) string {
	for _, v := range values {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

func DistinctIDs(values []string) []string {
	seen := map[string]bool{}
	result := []string{}
	for _, v := range values {
		if s := strings.TrimSpace(v); s != "" && !seen[s] {
			result = append(result, s)
			seen[s] = true
		}
	}
	return result
}

func Initials(value string) string {
	var result []rune
	for _, field := range strings.Fields(value) {
		r, _ := utf8.DecodeRuneInString(field)
		result = append(result, unicode.ToUpper(r))
		if len(result) == 2 {
			break
		}
	}
	return string(result)
}

func SortableDate(value string) int64 {
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05", "2006-01-02T15:04", time.DateOnly} {
		if ts, err := time.Parse(layout, strings.TrimSpace(value)); err == nil {
			return ts.UnixMilli()
		}
	}
	return 0
}

// Instant.toString emits fractions in groups of three digits.
func ISO(t time.Time) string {
	n := t.Nanosecond()
	layout := "2006-01-02T15:04:05"
	switch {
	case n == 0:
	case n%1000000 == 0:
		layout += ".000"
	case n%1000 == 0:
		layout += ".000000"
	default:
		layout += ".000000000"
	}
	return t.UTC().Format(layout + "Z")
}

func UUID() string {
	var b [16]byte
	rand.Read(b[:])
	b[6] = b[6]&15 | 0x40
	b[8] = b[8]&63 | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
}

func TrimmedStrings(values []string) []string {
	trimmed := make([]string, 0, len(values))
	for _, value := range values {
		if v := strings.TrimSpace(value); v != "" {
			trimmed = append(trimmed, v)
		}
	}
	return trimmed
}

func ParseExactInstant(value string) *time.Time {
	t, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return nil
	}
	utc := t.UTC()
	return &utc
}

func ParseInstant(value string) *time.Time { return ParseExactInstant(strings.TrimSpace(value)) }
func MaxInstant(a, b *time.Time) *time.Time {
	if a == nil || b != nil && b.After(*a) {
		return b
	}
	return a
}

// JavaStringHash reproduces String.hashCode for data exchanged with Java clients.
func JavaStringHash(s string) int32 {
	var h int32
	for _, c := range utf16.Encode([]rune(s)) {
		h = 31*h + int32(c)
	}
	return h
}

// NameUUID is compatible with UUID.nameUUIDFromBytes for existing data keys.
func NameUUID(value string) string {
	id := md5.Sum([]byte(value))
	id[6] = id[6]&15 | 0x30
	id[8] = id[8]&63 | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}

// ReceiptID matches the persisted Java job identity. It is not a signature.
func ReceiptID(payload string) string {
	return fmt.Sprintf("%x", md5.Sum([]byte(payload)))
}
