package controller

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	account "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	notifications "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
)

type operatorUpdates struct {
	loadReleases func(context.Context, string) (service.ReleasePage, error)
	approveJob   func(context.Context, context.Context, string, string, string, func(service.ReleasePage) error) (dto.OperatorUpdateJobDTO, error)
	workerCtx    context.Context
	config       service.UpdateConfig
	product      string
}

func RegisterUpdates(ctx context.Context, mux *http.ServeMux, auth *accounts.Auth, product string) error {
	config, err := service.UpdateProperties(product)
	if err != nil {
		return err
	}
	updates := operatorUpdates{config: config, product: product, loadReleases: config.Releases, approveJob: (&service.UpdateJobs{Config: config}).Approve, workerCtx: ctx}
	approve := auth.RequireOperator(updates.approve)
	mux.HandleFunc("POST /operator/updates", approve)
	mux.HandleFunc("POST /operator/updates/jobs/{jobId}/rollback", approve)
	read := auth.RequireOperator(updates.readJob)
	mux.HandleFunc("GET /operator/updates", read)
	mux.HandleFunc("GET /operator/updates/jobs/{jobId}", read)
	mux.HandleFunc("GET /operator/updates/jobs/{jobId}/events", read)
	mux.HandleFunc("GET /operator/updates/releases", auth.RequireOperator(updates.releases))
	mux.HandleFunc("GET /operator/updates/releases/{version}", auth.RequireOperator(updates.releases))
	if _, err := api.ParseVersion(config.SoftwareVersion); err == nil {
		go updates.checkNotifications(ctx, auth.RolePublishers())
	}
	return nil
}

func releaseError(err error) int {
	switch {
	case errors.Is(err, service.ErrReleaseKey):
		return http.StatusPreconditionRequired
	case errors.Is(err, service.ErrReleaseMetadata):
		return http.StatusPreconditionFailed
	case errors.Is(err, service.ErrReleaseSource):
		return http.StatusServiceUnavailable
	case errors.Is(err, service.ErrReleaseChanged):
		return http.StatusConflict
	case errors.Is(err, service.ErrInvalidVersion):
		return http.StatusBadRequest
	default:
		return http.StatusBadGateway
	}
}

func (u operatorUpdates) releases(w http.ResponseWriter, r *http.Request, a account.Accounts, _ *account.Principal) {
	version := r.PathValue("version")
	page, err := u.loadReleases(r.Context(), version)
	if err != nil {
		w.WriteHeader(releaseError(err))
		return
	}
	if version != "" {
		bootstrap.JSON(w, 200, page.Items[0])
		return
	}
	if err := u.notify(r.Context(), page, a.Roles()); err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	bootstrap.JSON(w, 200, page)
}

func (u operatorUpdates) notify(ctx context.Context, page service.ReleasePage, p notifications.RolePublisher) error {
	current, err := api.ParseVersion(u.config.SoftwareVersion)
	if err != nil {
		return nil
	}
	for _, item := range page.Items {
		version := item.UpdateManifest.ReleaseVersion
		latest, err := api.ParseVersion(version)
		if err != nil || current.Compare(latest) >= 0 {
			continue
		}
		title, prefix := "New version", "Version "
		if u.product == "myscoutee" {
			title, prefix = "New MyScoutee version", "MyScoutee "
		}
		err = p.Publish(ctx, notifications.RoleEvent{
			Kind: "release-available", ID: version, Operators: true, Title: title, Body: prefix + version + " is available. Review it before installing.",
			Parameters: map[string]string{"releaseVersion": version}, OperatorTarget: "updates",
		})
		if err != nil {
			return err
		}
	}
	return nil
}

func (u operatorUpdates) checkNotifications(ctx context.Context, publishers []notifications.RolePublisher) {
	timer := time.NewTimer(2 * time.Minute)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			if f, err := os.Lstat(u.config.ReleasePublicKeyPath); err == nil && f.Mode().IsRegular() {
				page, err := u.loadReleases(ctx, "")
				if err == nil {
					for _, p := range publishers {
						err = errors.Join(err, u.notify(ctx, page, p))
					}
				}
				if err != nil && ctx.Err() == nil {
					log.Print("scheduled release notification check failed")
				}
			}
			timer.Reset(6 * time.Hour)
		}
	}
}

func (u operatorUpdates) readJob(w http.ResponseWriter, r *http.Request, a account.Accounts, _ *account.Principal) {
	var result any
	var err error
	id := r.PathValue("jobId")
	switch {
	case id == "":
		result, err = u.config.Overview(a.Demo)
	case strings.HasSuffix(r.URL.Path, "/events"):
		query := r.URL.Query()
		var after int64
		limit := 50
		if raw := query.Get("after"); raw != "" {
			after, err = strconv.ParseInt(raw, 10, 64)
		}
		if raw := query.Get("limit"); err == nil && raw != "" {
			var value int64
			value, err = strconv.ParseInt(raw, 10, 32)
			limit = int(value)
		}
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if a.Demo {
			w.WriteHeader(http.StatusConflict)
			return
		}
		result, err = u.config.UpdateEvents(id, after, limit)
	case a.Demo:
		w.WriteHeader(http.StatusConflict)
		return
	default:
		result, err = u.config.UpdateStatus(id)
	}
	switch {
	case errors.Is(err, service.ErrUpdateMissing):
		w.WriteHeader(http.StatusNotFound)
	case errors.Is(err, service.ErrUpdateRequest):
		w.WriteHeader(http.StatusBadRequest)
	case err != nil:
		w.WriteHeader(http.StatusInternalServerError)
	default:
		bootstrap.JSON(w, 200, result)
	}
}

func (u operatorUpdates) approve(w http.ResponseWriter, r *http.Request, a account.Accounts, p *account.Principal) {
	previous := r.PathValue("jobId")
	var announcementID string
	if previous == "" {
		var approval *dto.OperatorUpdateApprovalDTO
		if bootstrap.DecodeJSON(http.MaxBytesReader(w, r.Body, 65536), &approval) != nil || approval == nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		announcementID = approval.AnnouncementID
	}
	if a.Demo || !u.config.Enabled {
		w.WriteHeader(http.StatusConflict)
		return
	}
	job, err := u.approveJob(r.Context(), u.workerCtx, p.UserID, announcementID, previous, func(page service.ReleasePage) error {
		return u.notify(r.Context(), page, a.Roles())
	})
	switch {
	case err == nil:
		bootstrap.JSON(w, http.StatusAccepted, job)
	case errors.Is(err, service.ErrUpdateSpace):
		w.WriteHeader(http.StatusInsufficientStorage)
	case errors.Is(err, service.ErrUpdateMissing):
		w.WriteHeader(http.StatusNotFound)
	case errors.Is(err, service.ErrUpdateRequest):
		w.WriteHeader(http.StatusBadRequest)
	case errors.Is(err, service.ErrUpdateState):
		w.WriteHeader(http.StatusInternalServerError)
	default:
		w.WriteHeader(releaseError(err))
	}
}
