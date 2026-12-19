package service

import (
	"bytes"
	"cmp"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"strings"
	"syscall"

	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
)

func decode(raw []byte) ([]byte, error) {
	if bytes.HasSuffix(raw, []byte("=")) {
		return base64.StdEncoding.DecodeString(string(raw))
	}
	return base64.RawStdEncoding.DecodeString(string(raw))
}

func masterKey() []byte {
	path := cmp.Or(os.Getenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH"), "/etc/myscoutee/configuration/deployment-master-key")
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil
	}
	defer f.Close()
	if stat, err := f.Stat(); err != nil || !stat.Mode().IsRegular() || stat.Size() > 4096 {
		return nil
	}
	raw, err := io.ReadAll(io.LimitReader(f, 4097))
	defer clear(raw)
	if err != nil || len(raw) > 4096 {
		return nil
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 64 {
		key, err := hex.DecodeString(string(trimmed))
		if err == nil {
			return key
		}
	}
	key, err := decode(trimmed)
	if err != nil && len(raw) == 32 {
		return bytes.Clone(raw)
	}
	if err != nil || len(key) != 32 {
		clear(key)
		return nil
	}
	return key
}

const deploymentPrefix = "myscoutee/deployment-configuration/v1/"
const deploymentAlgorithm = "AES-256-GCM"

type DeploymentSecrets struct{}

var _ api.EmailSecrets = DeploymentSecrets{}
var _ api.SecretEncryption = DeploymentSecrets{}

func deploymentCipher(purpose string) (cipher.AEAD, string, []byte, error) {
	purpose = strings.TrimSpace(purpose)
	if purpose == "" {
		return nil, "", nil, errors.New("empty secret purpose")
	}
	key := masterKey()
	defer clear(key)
	if len(key) != 32 {
		return nil, "", nil, errors.New("deployment master key unavailable")
	}
	hash := sha256.Sum256(key)
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, "", nil, err
	}
	gcm, err := cipher.NewGCM(block)
	return gcm, "sha256:" + hex.EncodeToString(hash[:]), []byte(deploymentPrefix + purpose), err
}

func (DeploymentSecrets) Encrypt(purpose, plaintext string) (dto.EncryptedSecret, error) {
	if strings.TrimSpace(plaintext) == "" {
		return dto.EncryptedSecret{}, errors.New("blank deployment secret")
	}
	gcm, id, aad, err := deploymentCipher(purpose)
	if err != nil {
		return dto.EncryptedSecret{}, err
	}
	nonce := make([]byte, gcm.NonceSize())
	rand.Read(nonce)
	data := []byte(plaintext)
	defer clear(data)
	encrypted := gcm.Seal(nil, nonce, data, aad)
	return dto.EncryptedSecret{Algorithm: deploymentAlgorithm, KeyID: id, Nonce: base64.StdEncoding.EncodeToString(nonce), Ciphertext: base64.StdEncoding.EncodeToString(encrypted)}, nil
}

func openSecret(purpose string, env dto.EncryptedSecret) ([]byte, error) {
	gcm, id, aad, err := deploymentCipher(purpose)
	if err != nil {
		return nil, err
	}
	if env.Algorithm != deploymentAlgorithm || subtle.ConstantTimeCompare([]byte(id), []byte(env.KeyID)) != 1 {
		return nil, errors.New("unsupported deployment key")
	}
	nonce, err := decode([]byte(env.Nonce))
	if err != nil || len(nonce) != gcm.NonceSize() {
		return nil, errors.New("invalid deployment nonce")
	}
	data, err := decode([]byte(env.Ciphertext))
	if err != nil || len(data) <= gcm.Overhead() {
		return nil, errors.New("invalid deployment ciphertext")
	}
	return gcm.Open(nil, nonce, data, aad)
}

func (DeploymentSecrets) Verify(purpose string, env dto.EncryptedSecret) bool {
	plaintext, err := openSecret(purpose, env)
	clear(plaintext)
	return err == nil
}

func (DeploymentSecrets) Decrypt(purpose string, env dto.EncryptedSecret) (string, error) {
	data, err := openSecret(purpose, env)
	defer clear(data)
	return string(data), err
}

func (s DeploymentSecrets) EncryptEmailSecret(_ context.Context, purpose api.EmailPurpose, plaintext string) (*dto.EncryptedSecret, error) {
	env, err := s.Encrypt(purpose.AAD(), plaintext)
	if err != nil {
		return nil, err
	}
	return &env, nil
}

func (s DeploymentSecrets) DecryptEmailSecret(_ context.Context, purpose api.EmailPurpose, env *dto.EncryptedSecret) (*string, error) {
	if env == nil {
		return nil, nil
	}
	plain, err := s.Decrypt(purpose.AAD(), *env)
	if err != nil {
		return nil, err
	}
	return &plain, nil
}
