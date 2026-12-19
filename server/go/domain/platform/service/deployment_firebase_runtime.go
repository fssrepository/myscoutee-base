package service

import (
	"context"
	"errors"
	"strings"
	"sync"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"github.com/fssrepository/myscoutee-base/server/go/common/config/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/config"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
)

func firebaseText(doc bson.M, key string) string {
	s, _ := doc[key].(string)
	return strings.TrimSpace(s)
}

func firebaseNumber(value any) int64 {
	switch n := value.(type) {
	case int32:
		return int64(n)
	case int64:
		return n
	case int:
		return int64(n)
	}
	return 0
}

func PublicFirebaseClient(f bson.M) bson.M {
	client, _ := f["publicClient"].(bson.M)
	value := bson.M{"projectId": firebaseText(f, "projectId"), "revision": firebaseNumber(f["revision"])}
	for _, key := range strings.Fields("apiKey authDomain storageBucket messagingSenderId appId measurementId vapidKey") {
		value[key] = firebaseText(client, key)
	}
	return value
}
func FirebaseClient(f bson.M) (bson.M, bool) {
	value := PublicFirebaseClient(f)
	for _, key := range strings.Fields("apiKey authDomain messagingSenderId appId vapidKey") {
		if value[key] == "" {
			return nil, false
		}
	}
	for _, kind := range []string{"authentication", "messaging"} {
		if f[kind+"CredentialEnvelope"] == nil || f[kind+"TestedRevision"] == nil || firebaseNumber(f[kind+"TestedRevision"]) != value["revision"] {
			return nil, false
		}
	}
	return value, value["projectId"] != ""
}

// Active deployment credentials supersede the startup service account. A broken
// active revision must not silently switch authentication to a different project.
type DeploymentFirebaseRuntime struct {
	db                        *mongo.Database
	config                    *config.Runtime
	startup                   *Firebase
	mu                        sync.Mutex
	authentication, messaging runtimeClient
}

type runtimeClient struct {
	revision int64
	envelope dto.EncryptedSecret
	client   *Firebase
}

func NewDeploymentFirebaseRuntime(ctx context.Context, db *mongo.Database, changes *mongoconfig.Changes, c *config.Runtime) (*DeploymentFirebaseRuntime, error) {
	startup, err := StartupClient(c)
	if err != nil {
		return nil, err
	}
	rt := &DeploymentFirebaseRuntime{db: db, config: c, startup: startup}
	refresh := func(ctx context.Context) (time.Time, error) {
		return time.Time{}, rt.Refresh(ctx)
	}
	_, _ = refresh(ctx)
	if changes != nil {
		changes.Watch(mongoconfig.Subscription{Name: "firebase-runtime", Collections: []string{"deploymentConfigurations"}, Fields: []string{"firebase"}, Run: refresh})
	}
	return rt, nil
}

func (rt *DeploymentFirebaseRuntime) configuration(ctx context.Context) (bson.M, error) {
	var config struct {
		Firebase bson.M `bson:"firebase"`
	}
	err := rt.db.Collection("deploymentConfigurations").FindOne(ctx, bson.M{"_id": "deployment-configuration"}, options.FindOne().SetProjection(bson.M{"firebase": 1})).Decode(&config)
	if errors.Is(err, mongo.ErrNoDocuments) {
		return nil, nil
	}
	return config.Firebase, err
}

func (rt *DeploymentFirebaseRuntime) resolve(ctx context.Context, demo bool, kind string) (*Firebase, error) {
	if demo {
		return nil, errFirebase
	}
	f, err := rt.configuration(ctx)
	if err != nil {
		return nil, err
	}
	if f["active"] != true {
		if rt.startup == nil {
			return nil, errFirebase
		}
		return rt.startup, nil
	}
	if _, ok := FirebaseClient(f); !ok {
		return nil, errFirebase
	}
	project := firebaseText(f, "projectId")
	revision := firebaseNumber(f["revision"])
	row, ok := f[kind+"CredentialEnvelope"].(bson.M)
	if !ok {
		return nil, errFirebase
	}
	env := envelope(row)
	rt.mu.Lock()
	defer rt.mu.Unlock()
	current := &rt.messaging
	if kind == "authentication" {
		current = &rt.authentication
	}
	if current.client != nil && current.client.Project == project && current.revision == revision && current.envelope == env {
		return current.client, nil
	}
	plain, err := openSecret("firebase-"+kind+"-credential", env)
	if err != nil {
		return nil, errFirebase
	}
	defer clear(plain)
	client, err := NewFirebase(project, plain)
	if err != nil {
		return nil, err
	}
	*current = runtimeClient{revision: revision, envelope: env, client: client}
	return client, nil
}

func (rt *DeploymentFirebaseRuntime) AuthenticationProject(ctx context.Context, demo bool) (string, error) {
	client, err := rt.resolve(ctx, demo, "authentication")
	if err != nil {
		return "", err
	}
	return client.Project, nil
}

func (rt *DeploymentFirebaseRuntime) Messaging(ctx context.Context, demo bool) (*Firebase, error) {
	return rt.resolve(ctx, demo, "messaging")
}

func (rt *DeploymentFirebaseRuntime) Refresh(ctx context.Context) error {
	f, err := rt.configuration(ctx)
	_, valid := FirebaseClient(f)
	rt.config.SetDeploymentFirebase(err == nil && valid && f["active"] == true)
	rt.mu.Lock()
	rt.messaging, rt.authentication = runtimeClient{}, runtimeClient{}
	rt.mu.Unlock()
	return err
}
