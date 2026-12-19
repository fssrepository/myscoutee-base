package config

import (
	"os"
	"strings"
)

type RegionSecurityProperties struct{ EnabledFlag bool }

func LoadRegionSecurity() RegionSecurityProperties {
	return RegionSecurityProperties{strings.EqualFold(os.Getenv("AUTH_REGION_SECURITY_ENABLED"), "true")}
}

func (p RegionSecurityProperties) Enabled() bool { return p.EnabledFlag }
