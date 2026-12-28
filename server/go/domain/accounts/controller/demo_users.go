package controller

import (
	"context"
	"net/http"
	"strconv"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
)

type user struct {
	ID                                   string  `bson:"userId"`
	Workspace                            *string `bson:"workspaceGroupId"`
	Name, City, Initials, Gender, Status string
	Age                                  *int
	Images                               []string
	Operator                             bool
	Tier                                 string       `bson:"hostTier"`
	Location                             *Coordinates `bson:"locationCoordinates"`
	Text                                 string       `bson:"statusText"`
	Profile                              string       `bson:"profileStatus"`
	Completion                           int
	Version                              int    `bson:"profileFormVersion"`
	Deleted                              string `bson:"deletedAtIso"`
}

func (u user) avatar() string {
	for _, s := range u.Images {
		if s = strings.TrimSpace(s); s != "" {
			if base, ok := strings.CutSuffix(s, "/large.webp"); ok {
				return base + "/small.webp"
			}
			return s
		}
	}
	return ""
}

func (u user) selectable(role string) bool {
	trim := strings.TrimSpace
	if u.Workspace != nil || trim(u.ID) == "" || trim(u.Profile) == "onboarding" ||
		(trim(u.Name) == "" && u.Age == nil && u.Location == nil && u.avatar() == "") {
		return false
	}
	admin := strings.HasPrefix(trim(u.ID), "admin-demo-") || strings.EqualFold(trim(u.Tier), "admin")
	switch role {
	case "admin":
		return admin
	case "operator":
		return u.Operator
	default:
		return !admin && !u.Operator
	}
}

type ProfileKey struct{ Workspace, Account string }
type Memberships func(context.Context, *mongo.Database, map[ProfileKey]bool) (map[string][]string, error)
type Config struct{ Memberships Memberships }

func (c Config) list(ctx context.Context, db *mongo.Database, role string, limit int) ([]map[string]any, error) {
	fields := bson.M{"_id": 0}
	for _, k := range strings.Fields("userId workspaceGroupId accountUserId name age city initials images gender statusText completion profileFormVersion status profileStatus deletedAtIso hostTier operator locationCoordinates") {
		fields[k] = 1
	}
	opts := options.Find().SetSort(bson.D{{Key: "name", Value: 1}, {Key: "userId", Value: 1}}).SetCollation(&options.Collation{Locale: "en", Strength: 2}).SetProjection(fields)
	cursor, err := db.Collection("users").Find(ctx, bson.D{}, opts)
	if err != nil {
		return nil, err
	}
	defer cursor.Close(ctx)
	profiles := map[ProfileKey]bool{}
	var users []user
	var points []point
	seen := map[point]bool{}
	for (c.Memberships != nil || limit == 0 || len(users) < limit) && cursor.Next(ctx) {
		// Workspace profiles can follow the last selected user in name order.
		if workspace, ok := cursor.Current.Lookup("workspaceGroupId").StringValueOK(); ok {
			if c.Memberships != nil {
				account, _ := cursor.Current.Lookup("accountUserId").StringValueOK()
				profiles[ProfileKey{workspace, account}] = true
			}
			continue
		}
		if limit > 0 && len(users) >= limit {
			continue
		}
		var u user
		if err := cursor.Decode(&u); err != nil {
			return nil, err
		}
		if !u.selectable(role) {
			continue
		}
		users = append(users, u)
		if c.Memberships != nil {
			profiles[ProfileKey{Account: u.ID}] = true
		}
		if role == "member" && gated() && u.Location.valid() && !seen[u.Location.point()] {
			seen[u.Location.point()] = true
			points = append(points, u.Location.point())
		}
	}
	if err := cursor.Err(); err != nil {
		return nil, err
	}
	var groups map[string][]string
	if c.Memberships != nil {
		groups, err = c.Memberships(ctx, db, profiles)
		if err != nil {
			return nil, err
		}
	}
	regions, err := partitions(ctx, db, points)
	if err != nil {
		return nil, err
	}
	result := make([]map[string]any, 0, len(users))
	for _, u := range users {
		trim := strings.TrimSpace
		required := role == "member" && (!u.Location.valid() || gated() && trim(regions[u.Location.point()]) == "")
		gender := trim(u.Gender)
		item := map[string]any{"id": trim(u.ID), "name": u.Name, "city": u.City, "initials": u.Initials, "gender": gender, "locationCoordinates": u.Location, "locationRequired": required, "avatarUrl": u.avatar(), "statusText": u.Text, "completion": max(0, u.Completion), "profileFormVersion": max(0, u.Version), "status": trim(u.Status), "profileStatus": trim(u.Profile), "deletedAtIso": u.Deleted}
		if c.Memberships != nil {
			item["baseGroupTypes"] = append([]string{}, groups[u.ID]...)
			item["gender"] = "woman"
			if strings.EqualFold(gender, "man") {
				item["gender"] = "man"
			}
		} else {
			item["name"] = trim(u.Name)
			item["city"] = trim(u.City)
			item["initials"] = trim(u.Initials)
			item["statusText"] = trim(u.Text)
			item["deletedAtIso"] = trim(u.Deleted)
		}
		result = append(result, item)
	}
	return result, nil
}

func (c Config) Register(_ context.Context, mux *http.ServeMux, db bootstrap.Databases) error {
	mux.HandleFunc("GET /auth/demo-users", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		limit := 0
		if raw := q.Get("limit"); raw != "" {
			n, err := strconv.ParseInt(raw, 10, 32)
			if err != nil {
				w.WriteHeader(400)
				return
			}
			limit = max(1, min(500, int(n)))
		}
		role := strings.ToLower(strings.TrimSpace(q.Get("role")))
		if role != "admin" && role != "operator" {
			role = "member"
		}
		users, err := c.list(r.Context(), db.Demo, role, limit)
		if err != nil {
			w.WriteHeader(500)
			return
		}
		bootstrap.JSON(w, 200, users)
	})
	return nil
}
