package api

import (
	"errors"
	"strings"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
)

const HuaweiPlatform = "huawei-native"
const IOSPlatform = "ios-native"

var ErrDestination = errors.New("invalid device push destination")

type PushDestination struct {
	Token  string
	Huawei bool
}

func (d PushDestination) String() string {
	if d.Huawei {
		return "HUAWEI"
	}
	return "FIREBASE"
}

func Destination(firebase, huawei string) (PushDestination, error) {
	f, h := strings.TrimSpace(firebase), strings.TrimSpace(huawei)
	if f != "" && h != "" || strings.HasPrefix(f, "ios:") || strings.HasPrefix(f, "hms:") || util.Length(h) > 8188 {
		return PushDestination{}, ErrDestination
	}
	if h != "" {
		return PushDestination{h, true}, nil
	}
	return PushDestination{f, false}, nil
}

func (d PushDestination) Address() string {
	if d.Huawei {
		return "hms:" + d.Token
	}
	return d.Token
}

func (d PushDestination) DeliveryAddress(platform string) string {
	if platform == IOSPlatform && d.Token != "" {
		return "ios:" + d.Address()
	}
	return d.Address()
}
