package controller

import (
	"net/http/httptest"
	"testing"
)

func TestAccountEventIsOptIn(t *testing.T) {
	for _, enabled := range []string{"", "false", "true"} {
		t.Setenv("MYSCOUTEE_CAMPAIGN_MEASUREMENT", enabled)
		w := httptest.NewRecorder()
		AccountEvent(w, "completed")
		if (w.Header().Get("X-MyScoutee-Account-Event") == "completed") != (enabled == "true") {
			t.Fatal(enabled)
		}
	}
}
