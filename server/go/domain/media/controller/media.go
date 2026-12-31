package controller

import (
	"context"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	mediaauth "github.com/fssrepository/myscoutee-base/server/go/common/security/media"
	"github.com/fssrepository/myscoutee-base/server/go/domain/access/security"
	policy "github.com/fssrepository/myscoutee-base/server/go/domain/access/security/media"
	auth "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	chat "github.com/fssrepository/myscoutee-base/server/go/domain/chat/controller"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
	"github.com/fssrepository/myscoutee-base/server/go/domain/media/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/media/service"
)

const maxUpload = 10 << 20

type Media struct {
	store     service.ObjectStore
	chats     chat.ChatState
	resources policy.Resources
}

func Register(mux *http.ServeMux, a *auth.Auth, chats chat.ChatState, resources policy.Resources) service.ObjectStore {
	m := Media{chats: chats, resources: resources}
	if s := service.NewObjectStore(); s != nil {
		m.store = s
	}
	mux.HandleFunc("GET /media/public", m.public)
	mux.HandleFunc("GET /media/private", func(w http.ResponseWriter, r *http.Request) { m.private(w, r, a.Select(r)) })
	for _, path := range []string{"images", "audio", "documents", "images/import"} {
		mux.HandleFunc("POST /media/"+path, a.Require(m.upload))
	}
	return m.store
}

func (m Media) public(w http.ResponseWriter, r *http.Request) {
	key := r.URL.Query().Get("key")
	if !api.ValidKey(key) {
		w.WriteHeader(400)
		return
	}
	if !api.PublicKey(key) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Location", "/api/media/private?key="+api.EncodedKey(key))
		w.WriteHeader(http.StatusTemporaryRedirect)
		return
	}
	m.load(r.Context(), w, key, true)
}

func (m Media) private(w http.ResponseWriter, r *http.Request, a accounts.Accounts) {
	w.Header().Set("Cache-Control", "no-store")
	demo := bootstrap.ResolveDemo(r, false)
	a.Demo = demo
	viewer, err := mediaauth.AuthenticateMedia(r, demo, a.Sessions)
	if err != nil {
		w.WriteHeader(503)
		return
	}
	if viewer == "" {
		w.WriteHeader(401)
		return
	}
	key := r.URL.Query().Get("key")
	if !api.ValidKey(key) {
		w.WriteHeader(400)
		return
	}
	user, err := a.FindUser(r.Context(), viewer)
	if err != nil {
		w.WriteHeader(503)
		return
	}
	if user == nil || mapper.Text(user, "userId") != viewer {
		w.WriteHeader(403)
		return
	}
	chats := m.chats.Chats(a.DB, demo, a.Config.FirebaseEnabled(), user)
	access, err := policy.CanRead(r.Context(), chats, key, m.resources)
	if err != nil {
		w.WriteHeader(503)
		return
	}
	if !check(w, r.Context(), a, "media.read", viewer, viewer, key, map[string]bool{"actorCanReadMedia": access}) {
		return
	}
	if !access {
		w.WriteHeader(403)
		return
	}
	m.load(r.Context(), w, key, false)
}

func check(w http.ResponseWriter, ctx context.Context, a accounts.Accounts, key, actor, subject, resource string, facts map[string]bool) bool {
	allowed, err := security.Allows(ctx, a.DB, key, actor, subject, resource, facts)
	if err != nil {
		w.WriteHeader(503)
		return false
	}
	if !allowed {
		w.WriteHeader(403)
	}
	return allowed
}

func (m Media) load(ctx context.Context, w http.ResponseWriter, key string, public bool) {
	obj, err := (service.Storage{Store: m.store}).Load(ctx, key)
	if err != nil {
		w.WriteHeader(503)
		return
	}
	if obj == nil || len(obj.Bytes) == 0 {
		w.WriteHeader(404)
		return
	}
	content := obj.ContentType
	if mediaType, _, err := mime.ParseMediaType(content); err != nil || !strings.Contains(mediaType, "/") {
		content = "application/octet-stream"
	}
	w.Header().Set("Content-Type", content)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if public {
		w.Header().Set("Cache-Control", "max-age=31536000, public")
	} else {
		w.Header().Set("Cache-Control", "no-store, private")
	}
	if strings.HasPrefix(key, "private/documents/") {
		w.Header().Set("Content-Disposition", "attachment")
	}
	_, _ = w.Write(obj.Bytes)
}

func (m Media) upload(w http.ResponseWriter, r *http.Request, a accounts.Accounts, p *accounts.Principal) {
	ctx := r.Context()
	store := service.Storage{Store: m.store, Demo: a.Demo, Operator: p.Operator}
	actor := mapper.Text(p.User, "userId")
	path := strings.TrimPrefix(r.URL.Path, "/media/")
	optional := (a.Demo || a.Config.MemberFallback()) && path != "documents"
	r.Body = http.MaxBytesReader(w, r.Body, maxUpload)
	if path == "images/import" {
		var req struct {
			Owner  string `json:"ownerId"`
			Entity string `json:"entityId"`
			URL    string `json:"imageUrl"`
		}
		if bootstrap.DecodeJSON(r.Body, &req) != nil {
			w.WriteHeader(400)
			return
		}
		if !optional && !check(w, ctx, a, "user.media.import", actor, req.Owner, req.Owner, nil) {
			return
		}
		images, _ := store.ImportImageSet(ctx, req.Owner, req.Entity, req.URL)
		bootstrap.JSON(w, 200, imageResponse(images))
		return
	}
	if err := r.ParseMultipartForm(maxUpload); err != nil {
		var size *http.MaxBytesError
		if errors.As(err, &size) {
			w.WriteHeader(413)
		} else {
			w.WriteHeader(400)
		}
		return
	}
	defer r.MultipartForm.RemoveAll()
	if !r.Form.Has("ownerId") || path == "documents" && !r.Form.Has("entityId") {
		w.WriteHeader(400)
		return
	}
	owner, entity := r.Form.Get("ownerId"), r.Form.Get("entityId")
	if !optional && !check(w, ctx, a, "user.media.upload", actor, owner, owner, nil) {
		return
	}
	part, h, err := r.FormFile(strings.TrimSuffix(path, "s"))
	if err != nil {
		w.WriteHeader(400)
		return
	}
	defer part.Close()
	storeUpload(ctx, w, store, path, owner, entity, h, part)
}

func storeUpload(ctx context.Context, w http.ResponseWriter, store service.Storage, path, owner, entity string, h *multipart.FileHeader, part io.Reader) {
	data, err := io.ReadAll(part)
	if err != nil {
		w.WriteHeader(400)
		return
	}
	file := service.Upload{Name: h.Filename, ContentType: h.Header.Get("Content-Type"), Data: data}
	if path == "images" {
		set, err := store.StoreImageSet(ctx, owner, entity, file, false)
		writeImageUpload(w, set, err)
		return
	}
	ref, err := store.StoreFile(ctx, path, owner, entity, file)
	if err != nil || ref == "" {
		if path == "documents" {
			w.WriteHeader(400)
		} else {
			w.WriteHeader(503)
		}
		return
	}
	bootstrap.JSON(w, 200, bson.M{"uploaded": true, "url": ref})
}

func writeImageUpload(w http.ResponseWriter, set *api.StoredImageSet, err error) {
	if err != nil || set == nil || set.ImageURL == "" {
		w.WriteHeader(503)
		return
	}
	bootstrap.JSON(w, 200, imageResponse(set))
}

func imageResponse(s *api.StoredImageSet) bson.M {
	if s == nil || s.ImageURL == "" {
		return bson.M{"uploaded": false, "url": nil, "imageUrl": nil, "imageSet": nil, "originalUrl": nil, "smallUrl": nil, "mediumUrl": nil, "largeUrl": nil}
	}
	variants := bson.M{"originalUrl": s.OriginalURL, "smallUrl": s.SmallURL, "mediumUrl": s.MediumURL, "largeUrl": s.LargeURL}
	return bson.M{"uploaded": true, "imageUrl": s.ImageURL, "url": s.ImageURL, "imageSet": variants, "originalUrl": s.OriginalURL, "smallUrl": s.SmallURL, "mediumUrl": s.MediumURL, "largeUrl": s.LargeURL}
}
