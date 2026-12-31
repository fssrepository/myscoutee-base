package dto

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestTLSMaterialIsWriteOnly(t *testing.T) {
	var request TLSConfigurationUpdateDTO
	if err := json.Unmarshal([]byte(`{"enabled":true,"mode":"MANUAL","domain":"test.example","certificate":"chain","privateKey":"secret"}`), &request); err != nil {
		t.Fatal(err)
	}
	if !request.Enabled || request.Mode != TLSCertificateModeManual || request.Certificate != "chain" || request.PrivateKey != "secret" {
		t.Fatal("missing manual certificate input")
	}
	data, err := json.Marshal(request)
	if err != nil || !strings.Contains(string(data), `"domain":"test.example"`) || strings.Contains(string(data), "certificate") || strings.Contains(string(data), "privateKey") || request.String() != "TLSConfigurationUpdate[redacted]" {
		t.Fatal("unsafe TLS output")
	}
	before := request
	if err := json.Unmarshal([]byte(`{"domain":"changed","privateKey":3}`), &request); err == nil || request != before {
		t.Fatal("partially accepted invalid key")
	}
}
