// Package mongotest provides offline MongoDB replies and command capture for Go tests.
// The driver serializes the real commands. No server evaluates filters or updates.
package mongotest

import (
	"context"
	"slices"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/internal/testutil"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/event"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
	"go.mongodb.org/mongo-driver/v2/x/mongo/driver/drivertest"
)

type Fixture struct {
	DB       *mongo.Database
	Commands []bson.Raw
}

func New(t testing.TB, replies ...bson.D) *Fixture {
	t.Helper()
	return Capture(t, nil, replies...)
}

// Capture records only the requested command types, or all if names is empty.
// Like the mock deployment, a fixture is for one synchronous operation at a time.
func Capture(t testing.TB, names []string, replies ...bson.D) *Fixture {
	t.Helper()
	f := new(Fixture)
	monitor := &event.CommandMonitor{Started: func(_ context.Context, e *event.CommandStartedEvent) {
		if e.CommandName != "endSessions" && (len(names) == 0 || slices.Contains(names, e.CommandName)) {
			f.Commands = append(f.Commands, slices.Clone(e.Command))
		}
	}}
	opts := options.Client().SetMonitor(monitor).SetRetryReads(false).SetRetryWrites(false)
	// Match common/bootstrap.connect, including documents nested inside arrays.
	opts.SetBSONOptions(&options.BSONOptions{DefaultDocumentM: true, ObjectIDAsHexString: true})
	opts.Deployment = drivertest.NewMockDeployment(replies...)
	client, err := mongo.Connect(opts)
	testutil.Require(t, err)
	t.Cleanup(func() {
		testutil.Close(t, client.Disconnect(context.Background()))
	})
	f.DB = client.Database("test")
	return f
}
func Rows(collection string, rows ...any) bson.D {
	return bson.D{{Key: "ok", Value: 1}, {Key: "cursor", Value: bson.M{"id": int64(0), "ns": "test." + collection, "firstBatch": append(bson.A{}, rows...)}}}
}
func Value(row any) bson.D { return bson.D{{Key: "ok", Value: 1}, {Key: "value", Value: row}} }
func Written(n int) bson.D {
	return bson.D{{Key: "ok", Value: 1}, {Key: "n", Value: n}, {Key: "nModified", Value: n}}
}
func Failure() bson.D {
	return bson.D{{Key: "ok", Value: 0}, {Key: "errmsg", Value: "storage unavailable"}}
}
