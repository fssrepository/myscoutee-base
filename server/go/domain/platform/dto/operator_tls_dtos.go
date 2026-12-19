package dto

import "encoding/json"

type TLSCertificateMode string

const (
	TLSCertificateModeAutomatic TLSCertificateMode = "AUTOMATIC"
	TLSCertificateModeManual    TLSCertificateMode = "MANUAL"
)

type TLSConfigurationDTO struct {
	Capability            string             `json:"capability" bson:"capability"`
	UnavailableReason     *string            `json:"unavailableReason" bson:"unavailableReason,omitempty"`
	Enabled               bool               `json:"enabled" bson:"enabled"`
	Mode                  TLSCertificateMode `json:"mode" bson:"mode"`
	Domain                string             `json:"domain" bson:"domain"`
	ContactEmail          string             `json:"contactEmail" bson:"contactEmail"`
	AutoRenew             bool               `json:"autoRenew" bson:"autoRenew"`
	CertificateConfigured bool               `json:"certificateConfigured" bson:"certificateConfigured"`
	CertificateIssuer     *string            `json:"certificateIssuer" bson:"certificateIssuer,omitempty"`
	CertificateExpiresAt  *string            `json:"certificateExpiresAt" bson:"certificateExpiresAt,omitempty"`
	UpdatedAt             *string            `json:"updatedAt" bson:"updatedAt,omitempty"`
}

type TLSConfigurationUpdateDTO struct {
	Enabled      bool               `json:"enabled" bson:"enabled"`
	Mode         TLSCertificateMode `json:"mode" bson:"mode"`
	Domain       string             `json:"domain" bson:"domain"`
	ContactEmail string             `json:"contactEmail" bson:"contactEmail"`
	AutoRenew    bool               `json:"autoRenew" bson:"autoRenew"`
	Certificate  string             `json:"-" bson:"certificate"`
	PrivateKey   string             `json:"-" bson:"privateKey"`
}

type TLSJobDTO struct {
	JobID         string               `json:"jobId" bson:"jobId"`
	Phase         TLSJobPhase          `json:"phase" bson:"phase"`
	Percent       int32                `json:"percent" bson:"percent"`
	Message       *string              `json:"message" bson:"message,omitempty"`
	UpdatedAt     string               `json:"updatedAt" bson:"updatedAt"`
	Configuration *TLSConfigurationDTO `json:"configuration" bson:"configuration,omitempty"`
}

type TLSJobPhase string

const (
	TLSJobPhaseQueued    TLSJobPhase = "QUEUED"
	TLSJobPhaseRunning   TLSJobPhase = "RUNNING"
	TLSJobPhaseCompleted TLSJobPhase = "COMPLETED"
	TLSJobPhaseFailed    TLSJobPhase = "FAILED"
	TLSJobPhaseRejected  TLSJobPhase = "REJECTED"
)

type TLSTestKind string

const (
	TLSTestKindDomain      TLSTestKind = "DOMAIN"
	TLSTestKindCertificate TLSTestKind = "CERTIFICATE"
)

type TLSTestRequestDTO struct {
	Kind          TLSTestKind                `json:"kind" bson:"kind"`
	Configuration *TLSConfigurationUpdateDTO `json:"configuration,omitempty" bson:"configuration,omitempty"`
}

func (v *TLSConfigurationUpdateDTO) UnmarshalJSON(data []byte) error {
	type plain TLSConfigurationUpdateDTO
	var raw struct {
		plain
		Certificate string `json:"certificate"`
		PrivateKey  string `json:"privateKey"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	*v = TLSConfigurationUpdateDTO(raw.plain)
	v.Certificate = raw.Certificate
	v.PrivateKey = raw.PrivateKey
	return nil
}

func (TLSConfigurationUpdateDTO) String() string { return "TLSConfigurationUpdate[redacted]" }
