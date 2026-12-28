package document

import common "github.com/fssrepository/myscoutee-base/server/go/common/mongo"

type DeliveryChannels struct {
	PushEnabled        *bool `json:"pushEnabled,omitempty" bson:"pushEnabled,omitempty"`
	EmailEnabled       *bool `json:"emailEnabled,omitempty" bson:"emailEnabled,omitempty"`
	InAppEnabled       *bool `json:"inAppEnabled,omitempty" bson:"inAppEnabled,omitempty"`
	SupportChatEnabled *bool `json:"supportChatEnabled,omitempty" bson:"supportChatEnabled,omitempty"`
}

type MessageTemplate struct {
	PushTitle        string `json:"pushTitle" bson:"pushTitle"`
	PushBody         string `json:"pushBody" bson:"pushBody"`
	EmailTemplateKey string `json:"emailTemplateKey" bson:"emailTemplateKey"`
	EmailSubject     string `json:"emailSubject" bson:"emailSubject"`
	EmailBody        string `json:"emailBody" bson:"emailBody"`
	CtaPath          string `json:"ctaPath" bson:"ctaPath"`
}

const NotificationRuleConfigCollection = "notificationRuleConfigs"

type NotificationRuleConfig struct {
	ID               common.MongoID    `json:"id" bson:"_id"`
	SyncKey          string            `json:"syncKey" bson:"syncKey,omitempty"`
	RuleKey          string            `json:"ruleKey" bson:"ruleKey"`
	BaseGroupID      *string           `json:"baseGroupId" bson:"baseGroupId"`
	Label            string            `json:"label" bson:"label"`
	Category         string            `json:"category" bson:"category"`
	Description      string            `json:"description" bson:"description"`
	ActionKey        string            `json:"actionKey" bson:"actionKey"`
	TriggerKind      string            `json:"triggerKind" bson:"triggerKind"`
	Enabled          *bool             `json:"enabled,omitempty" bson:"enabled,omitempty"`
	ManualRunEnabled *bool             `json:"manualRunEnabled,omitempty" bson:"manualRunEnabled,omitempty"`
	AdminManageable  *bool             `json:"adminManageable,omitempty" bson:"adminManageable,omitempty"`
	Priority         *int32            `json:"priority,omitempty" bson:"priority,omitempty"`
	Channels         *DeliveryChannels `json:"channels,omitempty" bson:"channels,omitempty"`
	Timing           *Timing           `json:"timing,omitempty" bson:"timing,omitempty"`
	ScheduleSlots    []*ScheduleSlot   `json:"scheduleSlots" bson:"scheduleSlots"`
	Parameters       []ParameterField  `json:"parameters" bson:"parameters"`
	Message          *MessageTemplate  `json:"message,omitempty" bson:"message,omitempty"`
	RunState         *RunState         `json:"runState,omitempty" bson:"runState,omitempty"`
	RunHistory       []RunHistoryEntry `json:"runHistory" bson:"runHistory"`
	CreatedDate      string            `json:"createdDate" bson:"createdDate"`
	CreatedUser      string            `json:"createdUser" bson:"createdUser"`
	UpdatedDate      string            `json:"updatedDate" bson:"updatedDate"`
	UpdatedUser      string            `json:"updatedUser" bson:"updatedUser"`
}

type ParameterField struct {
	Key         string            `json:"key" bson:"key"`
	Label       string            `json:"label" bson:"label"`
	LabelKey    string            `json:"labelKey" bson:"labelKey"`
	Group       string            `json:"group" bson:"group"`
	GroupKey    string            `json:"groupKey" bson:"groupKey"`
	ValueType   string            `json:"valueType" bson:"valueType"`
	NumberValue *float64          `json:"numberValue,omitempty" bson:"numberValue,omitempty"`
	TextValue   string            `json:"textValue" bson:"textValue"`
	Unit        string            `json:"unit" bson:"unit"`
	Options     []ParameterOption `json:"options" bson:"options"`
	Strategy    string            `json:"strategy" bson:"strategy"`
	StrategyKey string            `json:"strategyKey" bson:"strategyKey"`
	ReadOnly    *bool             `json:"readOnly,omitempty" bson:"readOnly,omitempty"`
}

type ParameterOption struct {
	Value    string `json:"value" bson:"value"`
	Label    string `json:"label" bson:"label"`
	LabelKey string `json:"labelKey" bson:"labelKey"`
}

type RunHistoryEntry struct {
	ID             string `json:"id" bson:"id"`
	Trigger        string `json:"trigger" bson:"trigger"`
	RunnerUser     string `json:"runnerUser" bson:"runnerUser"`
	StartedAtISO   string `json:"startedAtIso" bson:"startedAtIso"`
	FinishedAtISO  string `json:"finishedAtIso" bson:"finishedAtIso"`
	DurationMillis *int64 `json:"durationMillis,omitempty" bson:"durationMillis,omitempty"`
	ProcessedCount *int32 `json:"processedCount,omitempty" bson:"processedCount,omitempty"`
	Status         string `json:"status" bson:"status"`
	Detail         string `json:"detail" bson:"detail"`
}

type RunState struct {
	ScheduleStartsAtISO      *string `json:"-" bson:"scheduleStartsAtIso,omitempty"`
	CurrentStatus            string  `json:"currentStatus" bson:"currentStatus"`
	ProgressPercent          *int32  `json:"progressPercent,omitempty" bson:"progressPercent,omitempty"`
	ProgressDetail           string  `json:"progressDetail" bson:"progressDetail"`
	StartedAtISO             string  `json:"startedAtIso" bson:"startedAtIso"`
	FinishedAtISO            string  `json:"finishedAtIso" bson:"finishedAtIso"`
	DurationMillis           *int64  `json:"durationMillis,omitempty" bson:"durationMillis,omitempty"`
	LastRunAtISO             string  `json:"lastRunAtIso" bson:"lastRunAtIso"`
	LastRunStatus            string  `json:"lastRunStatus" bson:"lastRunStatus"`
	LastRunDetail            string  `json:"lastRunDetail" bson:"lastRunDetail"`
	LastRunCount             *int32  `json:"lastRunCount,omitempty" bson:"lastRunCount,omitempty"`
	LastRunUser              string  `json:"lastRunUser" bson:"lastRunUser"`
	PendingClaimStartedAtISO string  `json:"pendingClaimStartedAtIso" bson:"pendingClaimStartedAtIso"`
	PendingClaimedCount      *int32  `json:"pendingClaimedCount,omitempty" bson:"pendingClaimedCount,omitempty"`
	PendingCount             *int32  `json:"pendingCount,omitempty" bson:"pendingCount,omitempty"`
	PendingCountUnit         string  `json:"pendingCountUnit" bson:"pendingCountUnit"`
	PendingCountUpdatedAtISO string  `json:"pendingCountUpdatedAtIso" bson:"pendingCountUpdatedAtIso"`
}

type ScheduleSlot struct {
	ID             string `json:"id" bson:"id"`
	Frequency      string `json:"frequency" bson:"frequency"`
	Date           string `json:"date" bson:"date"`
	DayOfWeek      *int32 `json:"dayOfWeek,omitempty" bson:"dayOfWeek,omitempty"`
	Time           string `json:"time" bson:"time"`
	Timezone       string `json:"timezone" bson:"timezone"`
	CronExpression string `json:"cronExpression" bson:"cronExpression"`
	ActionKey      string `json:"actionKey" bson:"actionKey"`
	Enabled        *bool  `json:"enabled,omitempty" bson:"enabled,omitempty"`
}

type Timing struct {
	Mode            string `json:"mode" bson:"mode"`
	DelayMinutes    *int32 `json:"delayMinutes,omitempty" bson:"delayMinutes,omitempty"`
	IntervalMinutes *int32 `json:"intervalMinutes,omitempty" bson:"intervalMinutes,omitempty"`
	IntervalSeconds *int32 `json:"intervalSeconds,omitempty" bson:"intervalSeconds,omitempty"`
	IntervalAmount  *int32 `json:"intervalAmount,omitempty" bson:"intervalAmount,omitempty"`
	IntervalUnit    string `json:"intervalUnit" bson:"intervalUnit"`
	Month           *int32 `json:"month,omitempty" bson:"month,omitempty"`
	DayOfMonth      *int32 `json:"dayOfMonth,omitempty" bson:"dayOfMonth,omitempty"`
	Time            string `json:"time" bson:"time"`
	Timezone        string `json:"timezone" bson:"timezone"`
	CronExpression  string `json:"cronExpression" bson:"cronExpression"`
}
