package controller

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
)

func Realtime(w http.ResponseWriter, r *http.Request, _ service.Accounts, p *service.Principal) {
	var input struct{ UserID, Cursor string }
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		w.WriteHeader(400)
		return
	}
	if p.User == nil {
		return
	}
	out := service.RealtimeSnapshot(p.User)
	menu := service.MenuCounters(p.User)
	support := menu["chat"].(bson.M)["supportCases"].(bson.M)
	// Keep the support record in its Java format and include pending direct requests.
	out["cursor"] = fmt.Sprintf("%s:%d:%d:UserSupportCaseCountersDto[pending=%d, warned=%d, picked=%d, solved=%d, blocked=%d, all=%d]:%s:%d:%d",
		strings.ReplaceAll(out["userId"].(string), ":", "%3A"), menu["chats"], menu["notifications"], support["pending"], support["warned"], support["picked"], support["solved"], support["blocked"], support["all"], out["profileStatus"], menu["contactRequestsPending"], menu["blockedCount"])
	out["counters"] = menu
	bootstrap.JSON(w, 200, out)
}
