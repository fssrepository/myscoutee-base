package api

type ResolvedDeploymentBranding struct {
	ProductName string `json:"productName" bson:"productName"`
	LogoURL     string `json:"logoUrl" bson:"logoUrl"`
	Revision    int64  `json:"revision" bson:"revision"`
}
