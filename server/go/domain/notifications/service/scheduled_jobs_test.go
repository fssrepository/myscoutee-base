package service

import (
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	mongoconfig "github.com/fssrepository/myscoutee-base/server/go/common/config/mongo"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestSchedulesAreRegisteredOncePerPhysicalDatabase(t *testing.T) {
	real, demo := mt.New(t), mt.New(t)
	for _, separate := range []bool{false, true} {
		db := bootstrap.Databases{Real: real.DB, Demo: real.DB, Changes: map[*mongo.Database]*mongoconfig.Changes{real.DB: {}, demo.DB: {}}}
		if separate {
			db.Demo = demo.DB
		}
		registries := ScheduledJobs(db, true)
		if len(registries) == 0 || registries[0].DB != real.DB || registries[0].Demo || !registries[0].ClearRetry {
			t.Fatal("incorrect real schedule")
		}
		if separate {
			if len(registries) != 2 || registries[1].DB != demo.DB || !registries[1].Demo || !registries[1].ClearRetry {
				t.Fatal("missing separate demo schedule")
			}
		} else if len(registries) != 1 {
			t.Fatal("duplicate schedule for shared database")
		}
		StartOutboxWorkers(db, registries, nil, nil, nil, nil, Routing{})
		if len(real.Commands)+len(demo.Commands) != 0 {
			t.Fatal("registration started processing jobs")
		}
	}
}
