package service

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"os"
	"strings"
	"testing"
)

func TestFacebookDeletionProof(t *testing.T) {
	const signed = "JKNNH6sR5FS_cX7rd2MQqCbQ7yuTr2qhD_1Eze7FQ4Q.eyJhbGdvcml0aG0iOiJITUFDLVNIQTI1NiIsInVzZXJfaWQiOiIxMjM0NTY3ODkwIn0"
	const invalidAlgorithm = "WyYxtblOuaReqn-995DbcZtW00y9h_ifD0vhKWU9-rw.eyJhbGdvcml0aG0iOiJ1bmV4cGVjdGVkIiwidXNlcl9pZCI6IjEyMzQ1Njc4OTAifQ"
	id := FacebookDeletionID(signed, "fixture")
	if id != "1234567890" || FacebookConfirmation(id).ConfirmationCode != "FBC775E7B757EDE630CD0AA111" {
		t.Fatal("incorrect deletion confirmation")
	}
	if FacebookDeletionID(signed, "different") != "" || FacebookDeletionID(signed+"a", "fixture") != "" || FacebookDeletionID(invalidAlgorithm, "fixture") != "" {
		t.Fatal("invalid proof accepted")
	}
}

func TestFacebookDeletionInputAndConfirmationOrigin(t *testing.T) {
	encode := base64.RawURLEncoding.EncodeToString
	sign := func(payload string) string {
		mac := hmac.New(sha256.New, []byte("fixture"))
		mac.Write([]byte(payload))
		return encode(mac.Sum(nil)) + "." + payload
	}
	for _, bad := range []string{"bad", ".x", "x.", "a\nb.c", "!.abc", sign("!"), sign(encode([]byte("{"))), sign(encode([]byte(`{"user_id":{}}`)))} {
		if FacebookDeletionID(bad, "fixture") != "" {
			t.Fatal("invalid input accepted")
		}
	}
	valid := sign(encode([]byte(`{"user_id":1234}`)))
	if FacebookDeletionID(valid, " ") != "" || FacebookDeletionID(valid, "fixture") != "1234" {
		t.Fatal("numeric identity")
	}
	t.Setenv("EMAIL_BASE_URL", "")
	if got := FacebookConfirmation("user"); !strings.HasPrefix(got.URL, "https://myscoutee.com/") {
		t.Fatal(got)
	}
	if err := os.Unsetenv("EMAIL_BASE_URL"); err != nil {
		t.Fatal(err)
	}
	for profile, want := range map[string]string{"prod": "https://localhost/", "dev": "http://localhost/"} {
		t.Setenv("SPRING_PROFILES_ACTIVE", profile)
		if got := FacebookConfirmation("user"); !strings.HasPrefix(got.URL, want) {
			t.Fatal(got)
		}
	}
}
