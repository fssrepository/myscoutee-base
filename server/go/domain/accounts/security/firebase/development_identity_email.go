package firebase

import (
	"errors"
	"strings"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
)

func DevelopmentIdentityEmail(profile string) (string, error) {
	profile = strings.TrimSpace(profile)
	if profile == "" {
		return "", errors.New("a profile id is required for a development identity email")
	}
	return "member+" + strings.ReplaceAll(util.NameUUID(profile), "-", "") + "@myscoutee.local", nil
}
