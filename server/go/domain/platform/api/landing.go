package api

import (
	"encoding/json"
	"net/http"
	"slices"
)

type LandingEntry struct {
	Default   string   `json:"defaultWorkspaceType"`
	Available []string `json:"availableWorkspaceTypes"`
}

// LandingConfiguration reads the presentation settings selected by nginx for this client.
func LandingConfiguration(w http.ResponseWriter, r *http.Request) (LandingEntry, bool) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Add("Vary", "User-Agent")
	var entry LandingEntry
	raw := r.Header.Get("X-MyScoutee-Landing")
	if raw == "" || json.Unmarshal([]byte(raw), &entry) != nil || !slices.Contains(entry.Available, entry.Default) {
		return LandingEntry{}, false
	}
	return entry, true
}
