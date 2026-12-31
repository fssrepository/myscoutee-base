package controller

import (
	"net/http"
	"strings"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	auth "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
)

type deviceRequest struct {
	DeviceID string `json:"deviceId"`
	Platform string `json:"platform"`
	Firebase string `json:"firebaseToken"`
	Huawei   string `json:"huaweiToken"`
	Enabled  *bool  `json:"notificationsEnabled"`
}

func RegisterDevices(mux *http.ServeMux, authn *auth.Auth) {
	RegisterDevicesWithOwner(mux, authn, func(a service.Accounts) api.AccountDevices { return service.Devices{DB: a.DB} })
}

func RegisterDevicesWithOwner(mux *http.ServeMux, authn *auth.Auth, owner func(service.Accounts) api.AccountDevices) {
	handle := authn.Require(func(w http.ResponseWriter, r *http.Request, a service.Accounts, p *service.Principal) {
		var input deviceRequest
		remove := r.Method == http.MethodDelete
		if remove && r.ContentLength == 0 {
			input.DeviceID = r.URL.Query().Get("deviceId")
			input.Firebase = r.URL.Query().Get("firebaseToken")
		} else if bootstrap.DecodeJSON(r.Body, &input) != nil {
			w.WriteHeader(400)
			return
		}
		dest, err := api.Destination(input.Firebase, input.Huawei)
		if err != nil {
			w.WriteHeader(400)
			return
		}
		user, _ := p.User["userId"].(string)
		id, platform := strings.TrimSpace(input.DeviceID), strings.TrimSpace(input.Platform)
		if user == "" || id == "" && dest.Token == "" {
			return
		}
		devices := owner(a)
		if remove {
			err = devices.Remove(r.Context(), user, id, dest.Address())
		} else {
			if (platform == api.HuaweiPlatform) != dest.Huawei || platform == api.IOSPlatform && util.Length(dest.DeliveryAddress(platform)) > 8192 {
				w.WriteHeader(400)
				return
			}
			err = devices.Register(r.Context(), user, id, dest.Token, platform, input.Enabled)
		}
		if err != nil {
			w.WriteHeader(503)
		}
	})
	mux.HandleFunc("POST /activities/chats/devices", handle)
	mux.HandleFunc("DELETE /activities/chats/devices", handle)
}
