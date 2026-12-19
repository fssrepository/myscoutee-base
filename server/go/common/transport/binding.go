package transport

import (
	"context"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

// Binding uses the same capability-specific environment as the Java assemblies.
type Binding struct {
	Name, Credential string
}

func (b Binding) setting(suffix string) string {
	return os.Getenv("MYSCOUTEE_REMOTE_" + strings.ToUpper(strings.ReplaceAll(b.Name, "-", "_")) + "_" + suffix)
}
func (b Binding) Client() (*Client, error) {
	return NewClient(b.setting("URL"), b.setting(b.Credential), b.setting("ALLOW_INSECURE_HTTP") == "true", 2*time.Second, 10*time.Second)
}
func (b Binding) Protect(next http.Handler) (http.Handler, error) {
	return Internal(map[string]string{b.Name: b.setting(b.Credential)}, b.Name, next)
}
func (c *Client) For(demo bool) Remote {
	mode := Real
	if demo {
		mode = Demo
	}
	return Remote{Client: c, Mode: mode}
}

type JobScope struct {
	Active  *bool   `json:"active"`
	GroupID *string `json:"groupId"`
}

func (j JobScope) Valid() bool {
	return j.Active != nil && (j.GroupID == nil || *j.Active && util.Length(*j.GroupID) <= 512)
}

type UserCommand struct {
	Scope  JobScope `json:"scope"`
	UserID string   `json:"userId"`
}

func (v UserCommand) Valid() bool {
	return v.Scope.Valid() && (v.Scope.GroupID == nil || strings.TrimSpace(*v.Scope.GroupID) != "") && strings.TrimSpace(v.UserID) != "" && util.Length(v.UserID) <= 512
}

type Receipt struct {
	Completed bool `json:"completed"`
}

func Command[T any](db bootstrap.Databases, limit int64, unavailable string, fn func(context.Context, *mongo.Database, T) (any, error)) http.HandlerFunc {
	return Endpoint(func(r *http.Request) (any, error) {
		p, ok := Verified(r.Context())
		contentType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if !ok || !p.Mode.Valid() || contentType != "application/json" {
			return nil, ErrInvalid
		}
		var input T
		decoder := json.NewDecoder(http.MaxBytesReader(nil, r.Body, limit))
		if decoder.Decode(&input) != nil || decoder.Decode(new(any)) != io.EOF {
			return nil, ErrInvalid
		}
		selected := db.Real
		if p.Mode == Demo {
			selected = db.Demo
		}
		return fn(r.Context(), selected, input)
	}, unavailable)
}
