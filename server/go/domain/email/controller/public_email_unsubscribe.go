package controller

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"go.mongodb.org/mongo-driver/v2/mongo"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/email/service"
	i18n "github.com/fssrepository/myscoutee-base/server/go/domain/localization/service"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
)

const pageTemplate = `<!doctype html><html lang="%s"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>%s · %s</title>
<style nonce="%s">
*{box-sizing:border-box}body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px 16px;background:linear-gradient(145deg,#eef8f8,#f2f0fa);color:#203651;font:16px/1.6 system-ui,sans-serif}
main{width:min(100%%,460px);padding:32px;border:1px solid #d3e4e5;border-radius:22px;background:#fff;box-shadow:0 14px 48px #22354b12;text-align:center}
img{width:72px;height:72px;object-fit:contain}h1{font-size:24px;line-height:1.3;margin:20px 0 12px}p{margin:12px 0 24px;color:#52667d}
button{display:block;width:fit-content;max-width:100%%;margin:0 auto;min-height:42px;border:0;border-radius:24px;background:#207c80;color:white;font:600 15px system-ui;cursor:pointer;padding:10px 24px}
button:disabled{opacity:.6;cursor:default}button[aria-busy=true]:before{content:"";display:inline-block;width:14px;height:14px;margin-right:10px;border:2px solid #ffffff66;border-top-color:white;border-radius:50%%;animation:spin .7s linear infinite}
a{display:inline-block;margin-top:24px;color:#24668b;text-underline-offset:4px}small{display:block;color:#60758a}a:focus-visible,button:focus-visible{outline:3px solid #589bdf;outline-offset:4px}
@keyframes spin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){button[aria-busy=true]:before{animation:none}}@media(max-width:380px){main{padding:24px 20px}}
</style></head><body><main>
<img src="%s" alt="%s"><small>%s</small><h1>%s</h1>
<p id="message" role="status" aria-live="polite" data-confirm="%s" data-success="%s" data-invalid="%s" data-error="%s">%s</p>
<button id="confirm" type="button" disabled aria-busy="true" data-action="%s" data-pending="%s" data-retry="%s">%s</button>
<a href="https://myscoutee.com" rel="noreferrer">%s ↗</a>
<noscript><p>%s</p></noscript></main>
<script nonce="%s">
(()=>{'use strict';
  const token=new URLSearchParams(location.hash.slice(1)).get('token')||'';
  const button=document.getElementById('confirm'),message=document.getElementById('message');
  const endpoint=location.pathname.replace(/\/$/,'');let validated=false;
  async function request(confirm){
    button.disabled=true;button.setAttribute('aria-busy','true');button.textContent=button.dataset.pending;
    try{
      const response=await fetch(endpoint+(confirm?'':'/status'),{method:'POST',credentials:'omit',headers:{'Content-Type':'application/json'},body:JSON.stringify({token}),signal:AbortSignal.timeout(10000)});
      if(response.status===400){message.textContent=message.dataset.invalid;button.hidden=true;return;}
      if(!response.ok)throw Error('unavailable');
      const data=await response.json();validated=true;
      message.textContent=data.unsubscribed?message.dataset.success:message.dataset.confirm;
      button.hidden=data.unsubscribed;button.textContent=button.dataset.action;
    }catch{message.textContent=message.dataset.error;button.textContent=validated?button.dataset.action:button.dataset.retry;}
    finally{button.disabled=false;button.setAttribute('aria-busy','false');}
  }
  button.addEventListener('click',()=>request(validated));
  if(!/^[A-Za-z0-9_-]{20,2048}$/.test(token)){message.textContent=message.dataset.invalid;button.hidden=true;button.setAttribute('aria-busy','false');}
  else request(false);
})();
</script></body></html>
`

func registerUnsubscribe(mux *http.ServeMux, db bootstrap.Databases, labels map[*mongo.Database]*i18n.Cache, subs service.Subscriptions) {
	page := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		target := db.For(r)
		bundle := labels[target].Bundle(r.URL.Query().Get("lang"), r.Header.Get("Accept-Language"), "")
		brand, err := platform.Branding(r.Context(), target)
		if err != nil {
			w.WriteHeader(500)
			return
		}
		logo, err := subs.LogoURL(r.Context(), brand.LogoURL)
		if err != nil {
			w.WriteHeader(500)
			return
		}
		e := service.Escape
		l := func(key string) string { return e(bundle.Data["email.unsubscribe."+key]) }
		nonce := util.UUID()
		w.Header().Set("Content-Type", "text/html;charset=UTF-8")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; img-src 'self' https: http:; style-src 'nonce-"+nonce+"'; script-src 'nonce-"+nonce+"'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
		fmt.Fprintf(w, pageTemplate, e(bundle.Lang), l("title"), e(brand.ProductName), nonce, e(logo), e(brand.ProductName), e(brand.ProductName), l("title"), l("confirm"), l("success"), l("invalid"), l("error"), l("loading"), l("action"), l("pending"), l("retry"), l("loading"), l("landing"), l("javascript"), nonce)
	}
	post := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		var request struct {
			Token string `json:"token"`
		}
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 16384)).Decode(&request) != nil {
			w.WriteHeader(400)
			return
		}
		result, err := subs.Apply(r.Context(), db, request.Token, !strings.HasSuffix(r.URL.Path, "/status"))
		if errors.Is(err, service.ErrInvalidTicket) {
			w.WriteHeader(400)
			return
		}
		if err != nil {
			w.WriteHeader(500)
			return
		}
		bootstrap.JSON(w, 200, map[string]bool{"unsubscribed": result})
	}
	for _, path := range []string{"/public/email/unsubscribe", "/api/public/email/unsubscribe"} {
		mux.HandleFunc("GET "+path, page)
		mux.HandleFunc("POST "+path, post)
		mux.HandleFunc("POST "+path+"/status", post)
	}
}
