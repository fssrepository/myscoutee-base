package dto

type EncryptedSecret struct {
	Algorithm  string `json:"algorithm" bson:"algorithm"`
	KeyID      string `json:"keyId" bson:"keyId"`
	Nonce      string `json:"nonce" bson:"nonce"`
	Ciphertext string `json:"ciphertext" bson:"ciphertext"`
}
