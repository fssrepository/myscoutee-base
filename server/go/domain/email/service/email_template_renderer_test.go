package service

import (
	"strings"
	"testing"
)

func TestTemplateBoundaries(t *testing.T) {
	key := "user" + strings.Repeat(".field", 20000)
	got := RenderHTML("support@domain.tld {{ name }} @unknown @"+key+".", map[string]string{"domain.tld": "bad", "name": "@alias", "alias": "<Á & '>", key: "Ada"})
	if got != "support@domain.tld &lt;&Aacute; &amp; &#39;&gt; @unknown Ada." {
		t.Fatal(got)
	}
}
