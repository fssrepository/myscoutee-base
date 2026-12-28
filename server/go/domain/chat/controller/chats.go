package controller

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/common/redis"
	auth "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/websocket"
	notifications "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
)

type ChatState struct {
	notifications notifications.Routing
	sessions      *service.SessionRegistry
	client        redis.Client
	presentation  service.Presentation
}

func (s ChatState) Connected(demo bool, chat, user string) bool {
	return s.sessions.Connected(demo, chat, user)
}

func (s ChatState) Chats(db *mongo.Database, demo, firebase bool, profile bson.M) service.Chats {
	return service.Chats{Notifications: s.notifications, Sessions: s.sessions, Firebase: firebase, Demo: demo, Redis: s.client, Directory: service.Directory{DB: db}, Presentation: s.presentation, Profile: profile}
}

// ClientState prepares outgoing chat operations without starting the
// communication owner's Redis subscriber or call timer.
func ClientState(a *auth.Auth, client redis.Client, presentation service.Presentation) ChatState {
	return ChatState{notifications: a.Notifications, sessions: &service.SessionRegistry{}, client: client, presentation: presentation}
}

func RegisterChats(parent context.Context, mux *http.ServeMux, a *auth.Auth, client redis.Client, presentation service.Presentation) ChatState {
	state := ChatState{notifications: a.Notifications, sessions: service.StartSessions(parent, client), client: client, presentation: presentation}
	handler := a.Require(func(w http.ResponseWriter, r *http.Request, accounts accounts.Accounts, p *accounts.Principal) {
		ctx := r.Context()
		chats := state.Chats(accounts.DB, accounts.Demo, accounts.Config.FirebaseEnabled(), p.User)
		if r.URL.Path == "/activities/chats/ws" {
			websocket.Serve(parent, w, r, chats)
			return
		}
		var result bson.M
		var status int
		list := r.URL.Path == "/activities/chats"
		q := r.URL.Query()
		if id := r.PathValue("leaveId"); id != "" {
			result, status = chats.LeaveChat(ctx, id)
		} else if id := r.PathValue("chatId"); id != "" {
			action := r.PathValue("action")
			if r.PathValue("messageId") == "" {
				action = "send"
			} else if action == "send" {
				w.WriteHeader(404)
				return
			}
			var req dto.MessageRequest
			if action != "delete" && json.NewDecoder(r.Body).Decode(&req) != nil {
				w.WriteHeader(400)
				return
			}
			result, status = chats.WriteMessage(ctx, id, r.PathValue("messageId"), action, q.Get("userId"), "", req)
		} else if r.Method == "POST" {
			var req struct {
				Target string `json:"targetUserId"`
			}
			if json.NewDecoder(r.Body).Decode(&req) != nil {
				w.WriteHeader(400)
				return
			}
			result, status = chats.Contact(ctx, req.Target)
		} else if !q.Has("userId") {
			w.WriteHeader(400)
			return
		} else if list || r.PathValue("path") == "page" {
			query := service.PageQuery{Limit: 100}
			if !list {
				var valid bool
				query, valid = pageQuery(r)
				if !valid {
					w.WriteHeader(400)
					return
				}
			}
			result, status = chats.Page(ctx, query)
		} else if first, second, ok := strings.Cut(r.PathValue("path"), "/"); ok && first == "by-id" {
			result, status = chats.ByID(ctx, second)
		} else if ok && second == "messages" {
			limit := int64(20)
			if s := q.Get("limit"); s != "" {
				var err error
				limit, err = strconv.ParseInt(s, 10, 32)
				if err != nil {
					w.WriteHeader(400)
					return
				}
			}
			result, status = chats.Messages(ctx, first, q.Get("cursor"), q.Get("targetMessageId"), limit, true)
		} else if ok && second == "members/page" {
			query, valid := pageQuery(r)
			if !valid {
				w.WriteHeader(400)
				return
			}
			result, status = chats.Members(ctx, first, query)
		} else if ok && second == "header-sync" {
			var known *int64
			if s := q.Get("knownRevision"); s != "" {
				n, err := strconv.ParseInt(s, 10, 64)
				if err != nil {
					w.WriteHeader(400)
					return
				}
				known = &n
			}
			result, status = chats.Header(ctx, first, known)
		} else {
			w.WriteHeader(404)
			return
		}
		if status != 200 {
			w.WriteHeader(status)
			return
		}
		if list {
			bootstrap.JSON(w, 200, result["items"])
			return
		}
		bootstrap.JSON(w, 200, result)
	})
	mux.HandleFunc("GET /activities/chats", handler)
	mux.HandleFunc("POST /activities/chats/contact", handler)
	mux.HandleFunc("POST /activities/chats/{leaveId}/leave", handler)
	mux.HandleFunc("POST /activities/chats/{chatId}/messages", handler)
	mux.HandleFunc("POST /activities/chats/{chatId}/messages/{messageId}/{action}", handler)
	// /by-id/{chatId} and /{chatId}/header-sync overlap under net/http ServeMux.
	mux.HandleFunc("GET /activities/chats/{path...}", handler)
	return state
}

func pageQuery(r *http.Request) (service.PageQuery, bool) {
	q := r.URL.Query()
	p := service.PageQuery{Filter: q.Get("contextFilter"), Sort: q.Get("sort"), Direction: q.Get("sortDirection"), Secondary: q.Get("secondaryFilter"), Cursor: q.Get("cursor"), Start: q.Get("rangeStartIso"), End: q.Get("rangeEndIso"), CaseStatus: q.Get("supportCaseFilter")}
	var err error
	if s := q.Get("limit"); s != "" {
		p.Limit, err = strconv.ParseInt(s, 10, 32)
		if err != nil {
			return p, false
		}
	}
	if s := q.Get("pendingOnly"); s != "" {
		p.Pending, err = strconv.ParseBool(s)
		if err != nil {
			return p, false
		}
	}
	if s := q.Get("adminServiceOnly"); s != "" {
		p.Admin, err = strconv.ParseBool(s)
		if err != nil {
			return p, false
		}
	}
	return p, true
}
