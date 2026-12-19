package api

import "time"

type NotificationPolicy interface {
	NotificationWindowStartHour(fallback int) int
	NotificationWindowEndHour(fallback int) int
	NotificationMaxWorkers(fallback int) int
	NotificationMaxRetries(fallback int) int
	NotificationCollapseWindowSeconds(fallback int) int
	NotificationTopicThreshold(fallback int) int
	NotificationMulticastThreshold(fallback int) int
	NotificationInitialBackoff(fallback time.Duration) time.Duration
	NotificationOutboxPollDelayMs(fallback int64) int64
}
