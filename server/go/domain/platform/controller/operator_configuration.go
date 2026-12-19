package controller

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	account "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/mapper"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

type PaymentProviders func(context.Context, *mongo.Database) ([]bson.M, error)
type operatorConfiguration struct {
	providers  PaymentProviders
	exchange   func(string, bool) bool
	firebase   *service.DeploymentFirebaseRuntime
	real, demo sync.Mutex
}

const operatorPath = "/operator/configuration"

func RegisterConfiguration(mux *http.ServeMux, auth *accounts.Auth, providers PaymentProviders, exchange func(string, bool) bool) {
	c := &operatorConfiguration{providers: providers, exchange: exchange, firebase: auth.Firebase}
	handle := auth.RequireOperator(func(w http.ResponseWriter, r *http.Request, a account.Accounts, _ *account.Principal) {
		result, code := c.handle(r, a)
		if code != 200 {
			bootstrap.Reject(w, r, code)
			return
		}
		if r.URL.Path == operatorPath+"/tests" {
			if key, ok := result["message"].(string); ok {
				result["message"] = auth.RequestMessage(a.DB, r, key)
			}
		}
		bootstrap.JSON(w, 200, result)
	})
	mux.HandleFunc("PUT "+operatorPath, handle)
	mux.HandleFunc("GET "+operatorPath, handle)
	mux.HandleFunc("POST "+operatorPath+"/tests", handle)
	mux.HandleFunc("POST "+operatorPath+"/firebase/activate", handle)
}

func (c *operatorConfiguration) handle(r *http.Request, a account.Accounts) (bson.M, int) {
	ctx := r.Context()
	put := r.Method == http.MethodPut
	var update service.ConfigurationUpdate
	var admins []string
	var links bson.A
	if put {
		if json.NewDecoder(http.MaxBytesReader(nil, r.Body, 2<<20)).Decode(&update) != nil {
			return nil, 400
		}
		var valid bool
		admins, links, valid = update.Normalize()
		if !valid {
			return nil, 400
		}
	}
	test := r.URL.Path == operatorPath+"/tests"
	activate := r.URL.Path == operatorPath+"/firebase/activate"
	var request service.ConfigurationTest
	if test {
		if json.NewDecoder(http.MaxBytesReader(nil, r.Body, 2<<20)).Decode(&request) != nil || !request.Valid() {
			return nil, 400
		}
		if a.Demo {
			result, _ := request.Check(ctx, nil, "", util.ISO(time.Now()), true)
			return result, 200
		}
	}
	if activate && a.Demo {
		return nil, 409
	}
	lock := &c.real
	if a.Demo {
		lock = &c.demo
	}
	lock.Lock()
	defer lock.Unlock()
	var row bson.M
	collection := a.DB.Collection("deploymentConfigurations")
	if collection.FindOne(ctx, bson.M{"_id": "deployment-configuration"}).Decode(&row) != nil {
		return nil, 503
	}
	public, ok := publicDeployment(row, c.providers != nil)
	if !ok || row["socialLinks"] == nil {
		return nil, 503
	}
	f := row["firebase"].(bson.M)
	now := util.ISO(time.Now())
	if test {
		result, save := request.Check(ctx, f, str(public, "productName"), now, false)
		if save {
			if code := c.save(ctx, collection, row, now, false); code != 200 {
				return nil, code
			}
		}
		result["firebase"] = mapper.FirebaseConfiguration(f)
		return result, 200
	}
	reason := service.ConfigurationGap(row, c.providers != nil)
	if (activate || put) && reason != "" {
		return nil, 503
	}
	if activate {
		if _, ok := service.FirebaseClient(f); !ok {
			return nil, 409
		}
	}
	var providers []bson.M
	if c.providers != nil {
		var err error
		providers, err = c.providers(ctx, a.DB)
		if err != nil {
			if r.Method != http.MethodGet {
				return nil, 503
			}
			reason = strings.TrimSpace(reason + " Payment provider catalog is unavailable: " + err.Error())
			providers = []bson.M{}
		}
	}
	if put {
		row["socialLinks"] = links
		if code := update.Apply(row, providers, a.Demo, c.exchange); code != 200 {
			return nil, code
		}
		public, ok = publicDeployment(row, c.providers != nil)
		if !ok {
			return nil, 400
		}
	}
	if activate {
		f["active"], f["activatedAt"] = true, now
	}
	if activate || put {
		if code := c.save(ctx, collection, row, now, a.Demo); code != 200 {
			return nil, code
		}
	}
	if put {
		if _, err := a.Settings.UpdateAdminEmails(ctx, admins); err != nil {
			return nil, 500
		}
	}
	return mapper.OperatorConfiguration(row, public, providers, a.Settings.AdminEmails(), reason), 200
}

func (c *operatorConfiguration) save(ctx context.Context, collection *mongo.Collection, row bson.M, now string, demo bool) int {
	row["updatedAt"] = now
	changes := bson.M{"updatedAt": now, "firebase": row["firebase"]}
	for _, field := range strings.Fields("branding privacyContact integration socialLinks payment") {
		if value, ok := row[field]; ok {
			changes[field] = value
		}
	}
	result, err := collection.UpdateOne(ctx, bson.M{"_id": row["_id"], "version": row["version"]}, bson.M{"$set": changes, "$inc": bson.M{"version": int64(1)}})
	if err != nil {
		return 500
	}
	if result.MatchedCount != 1 {
		return 409
	}
	if !demo {
		_ = c.firebase.Refresh(ctx)
	}
	return 200
}
