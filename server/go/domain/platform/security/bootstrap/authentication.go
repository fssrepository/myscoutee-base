package bootstrap

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/config"
)

var provisioned = regexp.MustCompile(`^operator-[0-9a-f]{24}@deployment\.invalid$`)
var digestPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

func normalizeEmail(s string) string { return strings.ToLower(strings.TrimSpace(s)) }

type Bootstrap struct {
	Config   *config.Runtime
	mu       sync.Mutex
	identity string
	started  time.Time
	failed   int
}

func (b *Bootstrap) Check(email, password string) (string, int) {
	c := b.Config
	subject := normalizeEmail(c.BootstrapEmail)
	if subject != normalizeEmail(c.OperatorUser) || !provisioned.MatchString(subject) || !digestPattern.MatchString(c.PasswordSHA256) || subject != normalizeEmail(email) {
		return "", 404
	}
	if strings.TrimSpace(password) == "" || util.Length(password) > 512 {
		return "", 401
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	id := subject + ":" + c.PasswordSHA256
	now := time.Now()
	if id != b.identity || now.Before(b.started) || now.Sub(b.started) >= time.Minute {
		b.identity = id
		b.started = now
		b.failed = 0
	}
	if b.failed >= 5 {
		return "", 429
	}
	expected, _ := hex.DecodeString(c.PasswordSHA256)
	candidate := sha256.Sum256([]byte(password))
	if subtle.ConstantTimeCompare(expected, candidate[:]) != 1 {
		b.failed++
		return "", 401
	}
	b.failed = 0
	b.started = now
	return subject, 200
}

type BootstrapAccount[T any] struct {
	Account            T
	Enabled, NonLocked bool
}

func AuthenticateBootstrap[T any](ctx context.Context, b *Bootstrap, email, password string, loadOrCreate func(context.Context, string) (*BootstrapAccount[T], error)) (T, int, error) {
	var zero T
	subject, status := b.Check(email, password)
	if status != 200 {
		return zero, status, nil
	}
	v, err := loadOrCreate(ctx, subject)
	if err != nil {
		return zero, 500, err
	}
	if v == nil || !v.Enabled || !v.NonLocked {
		return zero, 401, nil
	}
	return v.Account, 200, nil
}
