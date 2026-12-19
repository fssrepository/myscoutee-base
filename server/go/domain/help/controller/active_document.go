package controller

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/domain/help/document"
)

type Config struct {
	Languages map[string]string
	Groups    []string
	Landing   []string
}

func (c Config) Language(requested, header string) string {
	if strings.TrimSpace(requested) != "" {
		return cmp.Or(c.SupportedLanguage(requested), "en")
	}
	for raw := range strings.SplitSeq(header, ",") {
		if name := c.SupportedLanguage(raw); name != "" {
			return name
		}
	}
	return "en"
}

func (c Config) SupportedLanguage(raw string) string {
	name := strings.ToLower(strings.TrimSpace(raw))
	if i := strings.IndexAny(name, ";-"); i > 0 {
		name = name[:i]
	}
	if _, ok := c.Languages[name]; ok {
		return name
	}
	return ""
}

func span(value, id string) string {
	switch strings.ToLower(value) {
	case "span-1", "compact", "single", "one", "1":
		return "span-1"
	case "span-2", "wide", "double", "two", "2":
		return "span-2"
	case "span-3", "full", "row", "all", "3":
		return "span-3"
	}
	switch id {
	case "affinity-network", "activity-event-entry", "activity-event-actions", "activity-event-hosting", "activity-chat-message-window", "contacts-list", "contacts-card", "contacts-private-methods", "assets-entry", "assets-card", "assets-editor", "assets-requests", "assets-scope", "event-editor-main", "event-editor-subevents":
		return "span-2"
	}
	return "span-1"
}

type object = map[string]any

func HeaderColor(raw string) string {
	switch value := strings.TrimSpace(raw); value {
	case "blue", "green", "rose", "violet", "slate":
		return value
	}
	return "amber"
}

func Presentation(kind, value string) string {
	if kind == "explanation" && value == "tour" {
		return "tour"
	}
	return "document"
}

func ProjectSection(s document.HelpCenterSection, kind string) object {
	trim := strings.TrimSpace
	var icon string
	switch kind {
	case "terms":
		icon = "rule"
	case "privacy":
		icon = "policy"
	case "explanation":
		icon = "tips_and_updates"
	default:
		icon = "help_outline"
	}
	images := []string{}
	for _, url := range s.ImageURLs {
		url = trim(url)
		if url != "" && !slices.Contains(images, url) {
			images = append(images, url)
		}
		if len(images) == 8 {
			break
		}
	}
	var step any
	if kind == "explanation" {
		step = trim(s.GuideStepID)
	}
	title := trim(s.Title)
	if title == "" {
		title = strings.ToUpper(kind[:1]) + kind[1:] + " section"
	}
	return object{"id": trim(s.ID), "icon": cmp.Or(trim(s.Icon), icon), "title": title, "blurb": trim(s.Blurb), "contentHtml": trim(s.ContentHTML), "imageUrls": images, "panelSpan": span(trim(s.PanelSpan), trim(s.ID)), "optional": kind == "privacy" && s.Optional != nil && *s.Optional, "guideStepId": step}
}

func ProjectRevision(r *document.HelpCenterRevision, kind, lang, label, key string) object {
	trim := strings.TrimSpace
	sections := make([]object, len(r.Sections))
	for i, s := range r.Sections {
		sections[i] = ProjectSection(s, kind)
	}
	title := trim(r.Title)
	var version int32
	if r.Version != nil {
		version = *r.Version
	}
	if title == "" {
		title = fmt.Sprintf("%s revision v%d", strings.ToUpper(kind[:1])+kind[1:], version)
	}
	return object{"id": string(r.ID), "documentKind": kind, "contextKey": key, "lang": lang, "languageLabel": label, "version": version, "title": title, "summary": trim(r.Summary), "description": trim(r.Description),
		"headerColor": HeaderColor(r.HeaderColor), "presentation": Presentation(kind, r.Presentation), "sections": sections, "active": r.Active != nil && *r.Active, "createdAtIso": trim(r.CreatedDate), "createdByUserId": trim(r.CreatedUser), "updatedAtIso": trim(r.UpdatedDate), "updatedByUserId": trim(r.UpdatedUser), "isSystem": r.IsSystem}
}

func GuideFields(ctx context.Context, db *mongo.Database, key string) ([]object, error) {
	fields := []object{}
	if key == "" {
		return fields, nil
	}
	opts := options.Find().SetSort(bson.D{{Key: "order", Value: 1}}).SetProjection(bson.M{"_id": 0, "id": 1, "screenKey": 1, "group": 1, "i18nKey": 1, "order": 1})
	cursor, err := db.Collection(document.HelpCenterGuideFieldCollection).Find(ctx, bson.M{"screenKey": key}, opts)
	if err != nil {
		return nil, err
	}
	if err = cursor.All(ctx, &fields); err != nil {
		return nil, err
	}
	return fields, nil
}

func (c Config) Active(ctx context.Context, db *mongo.Database, kind, lang, key string, group any) (object, error) {
	state := object{"activeRevision": nil, "revisions": []object{}, "auditTrail": []object{}, "availableLanguages": []object{}, "guideFields": []object{}}
	if kind == "privacy" {
		group = nil
	}
	filter := bson.M{"baseGroupId": group, "documentType": kind, "lang": lang, "active": true}
	if kind == "explanation" {
		if key == "" {
			return state, nil
		}
		filter["contextKey"] = key
		fields, err := GuideFields(ctx, db, key)
		if err != nil {
			return nil, err
		}
		state["guideFields"] = fields
	} else {
		key = ""
	}
	var doc document.HelpCenterRevision
	err := db.Collection("helpCenterRevisions").FindOne(ctx, filter, options.FindOne().SetSort(bson.D{{Key: "version", Value: -1}})).Decode(&doc)
	if errors.Is(err, mongo.ErrNoDocuments) {
		return state, nil
	}
	if err != nil {
		return nil, err
	}
	active := ProjectRevision(&doc, kind, lang, c.Languages[lang], key)
	state["activeRevision"] = active
	state["revisions"] = []object{active}
	return state, nil
}

func (c Config) Register(_ context.Context, mux *http.ServeMux, db bootstrap.Databases) error {
	for _, kind := range []string{"help", "privacy", "terms", "explanation"} {
		mux.HandleFunc("GET /"+kind+"/active", c.handler(db, kind, false))
	}
	if len(c.Landing) > 0 {
		mux.HandleFunc("GET /landing/explanation", c.handler(db, "explanation", true))
	}
	return nil
}

func (c Config) handler(db bootstrap.Databases, kind string, landing bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		param := "baseGroupId"
		if landing {
			if !q.Has("contextKey") {
				w.WriteHeader(400)
				return
			}
			if !slices.Contains(c.Landing, q.Get("contextKey")) {
				w.WriteHeader(404)
				return
			}
			param = "groupId"
		}
		var group any
		if len(c.Groups) > 0 && q.Has(param) {
			if !slices.Contains(c.Groups, q.Get(param)) {
				w.WriteHeader(400)
				return
			}
			group = q.Get(param)
		}
		lang := c.Language(q.Get("lang"), r.Header.Get("Accept-Language"))
		state, err := c.Active(r.Context(), db.For(r), kind, lang, strings.TrimSpace(q.Get("contextKey")), group)
		if err != nil {
			w.WriteHeader(500)
			return
		}
		bootstrap.JSON(w, 200, state)
	}
}
