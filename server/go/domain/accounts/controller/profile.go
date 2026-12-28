package controller

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"strconv"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	admin "github.com/fssrepository/myscoutee-base/server/go/domain/administration/api"
	telemetry "github.com/fssrepository/myscoutee-base/server/go/domain/administration/service"
	jobs "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
)

type ProfileWriter interface {
	Enrich(context.Context, service.Accounts, *service.Principal, bson.M, bson.M) int
	Saved(context.Context, service.Accounts, *service.Principal, bson.M, bson.M, bool, bool) error
	JobGroup(context.Context, *mongo.Database, bson.M) (*string, error)
}

// Decode as JSON so client data cannot be interpreted as MongoDB extended JSON.
func inputValue(v any) any {
	switch value := v.(type) {
	case map[string]any:
		d := bson.M{}
		for k, item := range value {
			d[k] = inputValue(item)
		}
		return d
	case []any:
		a := make(bson.A, len(value))
		for i, item := range value {
			a[i] = inputValue(item)
		}
		return a
	default:
		return v
	}
}

func profileFields(ctx context.Context, a service.Accounts, p *service.Principal, input bson.M) (bson.M, int) {
	u := p.User
	for _, key := range []string{"profileStatus", "previousProfileStatus"} {
		switch input[key] {
		case nil, "", "public", "friends only", "inactive", "blocked", "deleted", "onboarding":
		default:
			return nil, http.StatusBadRequest
		}
	}
	fields := service.ProfileState(u, input)
	for _, key := range []string{"name", "city", "initials", "gender", "headline", "about"} {
		if input[key] == nil && (key == "headline" || key == "about") {
			continue
		}
		value, _ := input[key].(string)
		fields[key] = value
	}
	fields["images"] = service.ProfileStrings(input["images"])
	fields["operator"] = u["operator"] == true || p.Operator
	if u["workspaceGroupId"] == nil && strings.TrimSpace(p.Email) != "" {
		email := strings.ToLower(strings.TrimSpace(p.Email))
		found, err := a.DB.Collection("users").CountDocuments(ctx, bson.M{"email": email, "userId": bson.M{"$ne": u["userId"]}}, options.Count().SetLimit(1))
		if err != nil {
			return nil, 503
		}
		if found > 0 {
			return nil, 409
		}
		fields["email"] = email
	}
	fields["locationCoordinates"] = nil
	partition := ""
	if input["locationCoordinates"] != nil {
		d, ok := input["locationCoordinates"].(bson.M)
		lat, latOK := d["latitude"].(float64)
		lon, lonOK := d["longitude"].(float64)
		if !ok || !latOK || !lonOK || math.Abs(lat) > 90 || math.Abs(lon) > 180 {
			return nil, 400
		}
		loc := point{lat, lon}
		keys, err := partitions(ctx, a.DB, []point{loc})
		if err != nil {
			return nil, 503
		}
		partition = keys[loc]
		current, _ := u["locationCoordinates"].(bson.M)
		retained := current["latitude"] == lat && current["longitude"] == lon && u["partitionKey"] != nil && u["partitionKey"] != ""
		if gated() && partition == "" && !retained {
			return nil, 403
		}
		fields["locationCoordinates"] = bson.M{"latitude": lat, "longitude": lon}
	}
	fields["partitionKey"] = storedPartition(u, partition)
	return fields, 0
}

func (a *Auth) RegisterProfileWrites(mux *http.ServeMux, writer ProfileWriter) {
	save := a.Require(func(w http.ResponseWriter, r *http.Request, accounts service.Accounts, p *service.Principal) {
		var raw map[string]any
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 2<<20)).Decode(&raw) != nil {
			w.WriteHeader(400)
			return
		}
		body := inputValue(raw).(bson.M)
		input := body
		extended := r.URL.Path == "/auth/me/profile-ext"
		if extended {
			input, _ = body["profile"].(bson.M)
		}
		id, _ := input["id"].(string)
		id = strings.TrimSpace(id)
		if id == "" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if code := editStatus(r, accounts, p, id); code != 0 {
			w.WriteHeader(code)
			return
		}
		ctx := r.Context()
		fields, status := profileFields(ctx, accounts, p, input)
		if status != 0 {
			w.WriteHeader(status)
			return
		}
		if writer != nil {
			if code := writer.Enrich(ctx, accounts, p, input, fields); code != 0 {
				w.WriteHeader(code)
				return
			}
		}
		// Preserve concurrent changes to device registrations, counters and credentials.
		stored, err := store.One[bson.M](accounts.DB.Collection("users").FindOneAndUpdate(ctx, bson.M{"userId": id}, bson.M{"$set": fields}, options.FindOneAndUpdate().SetReturnDocument(options.After)))
		if mongo.IsDuplicateKeyError(err) {
			w.WriteHeader(409)
			return
		}
		if err != nil {
			w.WriteHeader(503)
			return
		}
		if stored == nil {
			w.WriteHeader(404)
			return
		}
		var group *string
		if writer != nil {
			group, err = writer.JobGroup(ctx, accounts.DB, *stored)
			if err != nil {
				w.WriteHeader(503)
				return
			}
		}
		if was, now := p.User["accountPurgePendingCounterTracked"] == true, fields["accountPurgePendingCounterTracked"] == true; was != now {
			delta := -1
			if now {
				delta = 1
			}
			if jobs.AdjustPendingCount(ctx, accounts.DB, group, "account-purge", delta, "admin.jobs.table.affected") != nil {
				w.WriteHeader(503)
				return
			}
		}
		event := admin.AdminTelemetryEvent{EventKey: "profile.updated", Domain: "profiles", ActorUserID: id, EntityID: id}
		if writer != nil {
			event.EventKey = "profile.fill.sampled"
			event.Tags = map[string]string{"profileFillPercent": strconv.Itoa(min(100, service.Count((*stored)["completion"])))}
		}
		telemetry.Record(ctx, a.db.Redis, accounts.Demo, group, event)
		completingRegistration := p.User["profileStatus"] == "onboarding"
		p.User = *stored
		p.Admin = false
		p.Operator = p.User["operator"] == true
		result := p.Profile("")
		delete(result, "counterOverrides")
		if writer != nil {
			if err = writer.Saved(ctx, accounts, p, body, result, extended, completingRegistration); err != nil {
				w.WriteHeader(503)
				return
			}
		}
		if completingRegistration && !accounts.Demo && !p.Operator {
			switch p.User["profileStatus"] {
			case "public", "friends only":
				AccountEvent(w, "completed")
			}
		}
		bootstrap.JSON(w, 200, result)
	})
	mux.HandleFunc("POST /auth/me/profile", save)
	mux.HandleFunc("POST /auth/me/profile-ext", save)
}
