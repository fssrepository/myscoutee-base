package service

import "github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"

func ScheduledJobs(db bootstrap.Databases, clearRetry bool) []*NotificationRuleRegistry {
	real := &NotificationRuleRegistry{DB: db.Real, Redis: db.Redis, ClearRetry: clearRetry}
	real.Watch(db.Changes[db.Real])
	registries := []*NotificationRuleRegistry{real}
	if db.Real != db.Demo {
		demo := &NotificationRuleRegistry{DB: db.Demo, Demo: true, Redis: db.Redis, ClearRetry: clearRetry}
		demo.Watch(db.Changes[db.Demo])
		registries = append(registries, demo)
	}
	return registries
}
