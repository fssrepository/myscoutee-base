package mongotest

import (
	"go.mongodb.org/mongo-driver/v2/bson"
	"testing"
)

func TestCaptureFiltersAndSkipsSessionCleanup(t *testing.T) {
	f := Capture(t, []string{"ping", "endSessions"}, Written(0), Written(0), Written(0))
	for _, cmd := range []bson.D{{{Key: "ping", Value: 1}}, {{Key: "buildInfo", Value: 1}}, {{Key: "endSessions", Value: bson.A{}}}} {
		if err := f.DB.RunCommand(t.Context(), cmd).Err(); err != nil {
			t.Fatal(err)
		}
	}
	if len(f.Commands) != 1 || f.Commands[0].Lookup("ping").AsInt64() != 1 {
		t.Fatal(f.Commands)
	}
}
