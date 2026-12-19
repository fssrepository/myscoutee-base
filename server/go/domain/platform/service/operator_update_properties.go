package service

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

func UpdateProperties(product string) (UpdateConfig, error) {
	c := DefaultUpdateConfig()
	c.PackageName = product
	c.GitHubRepository = "fssrepository/" + product
	c.StateDir = "/var/lib/" + product + "/update"
	c.ReleasePublicKeyPath = "/etc/" + product + "/update/release-public-key.pem"
	for name, dest := range map[string]*string{
		"MYSCOUTEE_VERSION":                       &c.SoftwareVersion,
		"OPERATOR_UPDATE_GITHUB_REPOSITORY":       &c.GitHubRepository,
		"OPERATOR_UPDATE_STATE_DIR":               &c.StateDir,
		"OPERATOR_UPDATE_RELEASE_PUBLIC_KEY_PATH": &c.ReleasePublicKeyPath,
		"OPERATOR_UPDATE_TLS_CA_CERTIFICATE":      &c.TLSCA,
		"OPERATOR_UPDATE_RELEASE_API_ORIGIN":      &c.ReleaseAPIOrigin,
		"OPERATOR_UPDATE_RELEASE_DOWNLOAD_ORIGIN": &c.ReleaseDownloadOrigin,
	} {
		if value, ok := os.LookupEnv(name); ok {
			*dest = value
		}
	}
	c.Enabled = strings.EqualFold(os.Getenv("OPERATOR_UPDATE_ENABLED"), "true")
	c.MonitorEnabled = strings.EqualFold(os.Getenv("OPERATOR_UPDATE_MONITOR_ENABLED"), "true")
	c.IncludePrereleases = strings.EqualFold(os.Getenv("OPERATOR_UPDATE_INCLUDE_PRERELEASES"), "true")
	for name, dest := range map[string]*int64{"OPERATOR_UPDATE_MAX_ARTIFACT_BYTES": &c.MaxArtifactBytes, "OPERATOR_UPDATE_STAGING_SAFETY_RESERVE_BYTES": &c.StagingSafetyReserveBytes} {
		if v := os.Getenv(name); v != "" {
			n, err := strconv.ParseInt(v, 10, 64)
			if err != nil || n < 0 {
				return c, fmt.Errorf("invalid %s", name)
			}
			*dest = n
		}
	}
	for name, dest := range map[string]*time.Duration{"OPERATOR_UPDATE_DOWNLOAD_CONNECT_TIMEOUT": &c.ConnectTimeout, "OPERATOR_UPDATE_DOWNLOAD_TIMEOUT": &c.DownloadTimeout} {
		if v := os.Getenv(name); v != "" {
			if _, err := strconv.ParseUint(v, 10, 64); err == nil {
				v += "ms"
			}
			d, err := time.ParseDuration(v)
			if err != nil || d <= 0 {
				return c, fmt.Errorf("invalid %s", name)
			}
			*dest = d
		}
	}
	return c, nil
}
