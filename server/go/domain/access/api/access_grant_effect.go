package api

type AccessGrantEffect string

const (
	AccessGrantEffectAllow AccessGrantEffect = "ALLOW"
	AccessGrantEffectDeny  AccessGrantEffect = "DENY"
)
