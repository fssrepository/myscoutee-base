package service

import "testing"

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
