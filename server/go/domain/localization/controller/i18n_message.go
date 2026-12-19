package controller

import (
	"context"
	"net/http"

	"go.mongodb.org/mongo-driver/v2/mongo"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/domain/localization/service"
)

func Caches(ctx context.Context, db bootstrap.Databases) (map[*mongo.Database]*service.Cache, error) {

	real, err := service.Start(ctx, db.Real, db.Changes[db.Real])
	if err != nil {
		return nil, err
	}
	demo := real
	if db.Real != db.Demo {
		demo, err = service.Start(ctx, db.Demo, db.Changes[db.Demo])
		if err != nil {
			return nil, err
		}
	}
	return map[*mongo.Database]*service.Cache{db.Real: real, db.Demo: demo}, nil
}

func RegisterWithCaches(ctx context.Context, mux *http.ServeMux, db bootstrap.Databases) (map[*mongo.Database]*service.Cache, error) {
	caches, err := Caches(ctx, db)
	if err != nil {
		return nil, err
	}
	mux.HandleFunc("GET /i18n/bundle", func(w http.ResponseWriter, r *http.Request) {
		cache := caches[db.For(r)]
		q := r.URL.Query()
		w.Header().Set("Cache-Control", "no-store")
		bootstrap.JSON(w, 200, cache.Bundle(q.Get("lang"), r.Header.Get("Accept-Language"), q.Get("version")))
	})
	return caches, nil
}

func Register(ctx context.Context, mux *http.ServeMux, db bootstrap.Databases) error {
	_, err := RegisterWithCaches(ctx, mux, db)
	return err
}
