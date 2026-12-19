package mapper

import (
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
	"go.mongodb.org/mongo-driver/v2/bson"
	"strings"
)

func optional(row bson.M, key string) any {
	value, _ := row[key].(string)
	if value = strings.TrimSpace(value); value != "" {
		return value
	}
	return nil
}

func FirebaseConfiguration(f bson.M) bson.M {
	_, ready := service.FirebaseClient(f)
	client := service.PublicFirebaseClient(f)
	return bson.M{"projectId": client["projectId"], "publicConfiguration": client,
		"authenticationCredentialConfigured": f["authenticationCredentialEnvelope"] != nil,
		"messagingCredentialConfigured":      f["messagingCredentialEnvelope"] != nil,
		"active":                             f["active"] == true, "readyToActivate": ready, "authenticationTestedAt": optional(f, "authenticationTestedAt"),
		"messagingTestedAt": optional(f, "messagingTestedAt"), "activatedAt": optional(f, "activatedAt")}
}

// Map individual public fields. The persisted configuration also contains secrets.
func OperatorConfiguration(row, public bson.M, providers []bson.M, admins []string, reason string) bson.M {
	f, _ := row["firebase"].(bson.M)
	integration, _ := row["integration"].(bson.M)
	branding := bson.M{}
	for _, key := range strings.Fields("productName logoCharacterIndex homeLabel logoUrl revision socialLinks") {
		branding[key] = public[key]
	}
	if admins == nil {
		admins = []string{}
	}
	result := bson.M{"capability": "AVAILABLE", "unavailableReason": nil, "adminEmails": admins, "privacyContact": public["privacyContact"],
		"socialLinks": public["socialLinks"], "branding": branding, "integration": bson.M{"publicBaseUrl": optional(integration, "publicBaseUrl")},
		"firebase": FirebaseConfiguration(f), "updatedAt": optional(row, "updatedAt")}
	if reason != "" {
		result["capability"] = "BACKEND_UNAVAILABLE"
		result["unavailableReason"] = reason
	}
	if providers != nil {
		payment, _ := row["payment"].(bson.M)
		configured := payment["credentialEnvelope"] != nil
		view := bson.M{"availableProviders": providers, "credentialConfigured": configured, "credentialMask": nil, "exchangeRateUrl": payment["exchangeRateUrl"]}
		for _, key := range []string{"providerId", "publicBaseUrl", "merchantAccount"} {
			view[key] = optional(payment, key)
		}
		if configured {
			view["credentialMask"] = optional(payment, "credentialMask")
		}
		result["payment"] = view
	}
	return result
}
