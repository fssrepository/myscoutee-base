package controller

import (
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
)

func TestNewAuthRejectsInvalidSessionLimit(t *testing.T) {
	for _, value := range []string{"0", "-2", "invalid"} {
		t.Run(value, func(t *testing.T) {
			t.Setenv("AUTH_MAX_ACTIVE_SESSIONS", value)
			auth, err := NewAuth(t.Context(), bootstrap.Databases{}, nil)
			if auth != nil || err == nil || err.Error() != "invalid max-active-sessions" {
				t.Fatalf("got auth = %t, error = %v, want invalid session limit", auth != nil, err)
			}
		})
	}
}
