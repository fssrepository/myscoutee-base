package service

import (
	"context"
	"errors"
	"log"
	"os"
	"strconv"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/media/config"
	jobs "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
)

type MediaDeletionWorker struct {
	MediaDeletionProcessor
	Registry *jobs.NotificationRuleRegistry
	Group    *string
}

var _ DeletionQueue = MediaDeletionWorker{}

func StartDeletionWorkers(ctx context.Context, registries []*jobs.NotificationRuleRegistry, store ObjectStore, separateRetryQueue bool) ([]MediaDeletionWorker, error) {
	var workers []MediaDeletionWorker
	for _, registry := range registries {
		if err := config.EnsureDeletionIndexes(ctx, registry.DB, separateRetryQueue); err != nil {
			return nil, err
		}
		p := MediaDeletionProcessor{DB: registry.DB, Store: store, SeparateRetryQueue: separateRetryQueue}
		workers = append(workers, MediaDeletionWorker{MediaDeletionProcessor: p, Registry: registry})
	}
	delay, err := strconv.Atoi(os.Getenv("MEDIA_DELETION_CHECK_DELAY_MS"))
	if err != nil || delay <= 0 {
		delay = 10000
	}
	ticks := make([]func(context.Context) error, 0, len(workers))
	for _, worker := range workers {
		ticks = append(ticks, worker.tick)
	}
	go runDeletionChecks(ctx, ticks, time.Duration(delay)*time.Millisecond)
	return workers, nil
}

func runDeletionChecks(ctx context.Context, ticks []func(context.Context) error, delay time.Duration) {
	for ctx.Err() == nil {
		for _, tick := range ticks {
			if err := tick(ctx); err != nil && ctx.Err() == nil {
				log.Print("media deletion tick failed: ", err)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
	}
}

func (w MediaDeletionWorker) tick(ctx context.Context) error {
	groups, err := w.Registry.ConfiguredGroups(ctx, DeletionJob)
	if err != nil {
		return err
	}
	var problems error
	for _, job := range groups {
		run, err := job.Begin(ctx, jobs.ScheduledJob, "media.deletion.started", "scheduler", time.Now())
		if run != nil {
			err = w.processRun(ctx, run)
		}
		problems = errors.Join(problems, err)
	}
	return problems
}

// An administrator or a remote owner can have acquired this run already.
func (w MediaDeletionWorker) Run(ctx context.Context, actor string, started time.Time) error {
	job := jobs.JobRule{Registry: w.Registry, Group: w.Group, Key: DeletionJob}
	current, err := job.Find(ctx)
	if err != nil || current == nil || current.RunState == nil || current.RunState.StartedAtISO != util.ISO(started) || current.RunState.CurrentStatus != "running" {
		return err
	}
	return w.processRun(ctx, &jobs.JobRun{JobRule: job, Actor: actor, Started: started, Config: current})
}

func (w MediaDeletionWorker) processRun(ctx context.Context, run *jobs.JobRun) error {
	result, err := w.Process(ctx, run.Group, time.Now(), "", util.ISO(run.Started))
	status, detail := "completed", "media.deletion.completed"
	if err != nil {
		status, detail = "failed", "media.deletion.failed"
	} else if result.Failed > 0 {
		status, detail = "failed", "media.deletion.storage.failed"
	}
	_, err = run.Finish(ctx, result.Deleted, status, detail)
	return err
}
