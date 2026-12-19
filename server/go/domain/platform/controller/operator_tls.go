package controller

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	account "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
)

func RegisterTLS(mux *http.ServeMux, auth *accounts.Auth, stateDir string) {
	config := service.TLSService{
		Enabled:  strings.EqualFold(os.Getenv("OPERATOR_TLS_ENABLED"), "true"),
		StateDir: util.FirstNonBlank(os.Getenv("OPERATOR_TLS_STATE_DIR"), stateDir),
	}
	const path = "/operator/configuration/tls"
	handle := auth.RequireOperator(func(w http.ResponseWriter, r *http.Request, a account.Accounts, p *account.Principal) {
		tls := config
		tls.Demo = a.Demo
		serveTLS(w, r, tls, p.UserID)
	})
	mux.HandleFunc("GET "+path, handle)
	mux.HandleFunc("PUT "+path, handle)
	mux.HandleFunc("POST "+path+"/tests", handle)
	mux.HandleFunc("GET "+path+"/jobs/{jobId}", handle)
}

func serveTLS(w http.ResponseWriter, r *http.Request, tls service.TLSService, actor string) {
	code := http.StatusOK
	var value any
	var err error
	switch r.Method {
	case http.MethodPost, http.MethodPut:
		action := "APPLY"
		var update dto.TLSConfigurationUpdateDTO
		body := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2<<20))
		if r.Method == http.MethodPost {
			var test dto.TLSTestRequestDTO
			if body.Decode(&test) != nil || test.Configuration == nil || test.Kind != dto.TLSTestKindDomain && test.Kind != dto.TLSTestKindCertificate {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			update = *test.Configuration
			action = "TEST_" + string(test.Kind)
		} else if body.Decode(&update) != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if update.Mode != dto.TLSCertificateModeAutomatic && update.Mode != dto.TLSCertificateModeManual || r.Method == http.MethodPut && update.ContactEmail != "" && !tlsContactEmail(update.ContactEmail) {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		value, err = tls.Enqueue(action, update, actor)
		code = http.StatusAccepted
	default:
		if id := r.PathValue("jobId"); id != "" {
			value, err = tls.Status(id)
		} else {
			value, err = tls.Configuration()
		}
	}
	switch {
	case errors.Is(err, service.ErrInvalidTLS):
		w.WriteHeader(http.StatusBadRequest)
	case errors.Is(err, service.ErrJobMissing):
		w.WriteHeader(http.StatusNotFound)
	case err != nil:
		w.WriteHeader(http.StatusServiceUnavailable)
	default:
		bootstrap.JSON(w, code, value)
	}
}

func tlsContactEmail(value string) bool {
	name, host, ok := strings.Cut(value, "@")
	return ok && name != "" && host != "" && !strings.Contains(host, "@") && !strings.ContainsAny(value, " \t\r\n") && !strings.HasSuffix(host, ".")
}
