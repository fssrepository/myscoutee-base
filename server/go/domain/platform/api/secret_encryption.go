package api

import "github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"

type SecretEncryption interface {
	Encrypt(purpose, plaintext string) (dto.EncryptedSecret, error)
	Decrypt(purpose string, envelope dto.EncryptedSecret) (string, error)
}
