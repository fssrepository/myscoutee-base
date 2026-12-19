package controller

import (
	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
)

// Only expose the Firebase client if both credentials authenticate for their own purpose.
func verified(firebase bson.M) bool {
	for _, kind := range []string{"authentication", "messaging"} {
		env, _ := firebase[kind+"CredentialEnvelope"].(bson.M)
		credential := dto.EncryptedSecret{Algorithm: str(env, "algorithm"), KeyID: str(env, "keyId"), Nonce: str(env, "nonce"), Ciphertext: str(env, "ciphertext")}
		if !(service.DeploymentSecrets{}).Verify("firebase-"+kind+"-credential", credential) {
			return false
		}
	}
	return true
}
