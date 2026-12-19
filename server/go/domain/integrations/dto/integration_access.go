package dto

type IntegrationAccess struct {
	Revision int64           `json:"revision" bson:"revision"`
	MCP      Mode            `json:"mcp" bson:"mcp"`
	Clients  map[string]Mode `json:"clients" bson:"clients"`
}

type Mode string

const (
	Blocked Mode = "blocked"
	Write   Mode = "write"
	Read    Mode = "read"
	Full    Mode = "full"
)

func (m Mode) AllowsRead() bool { return m == Read || m == Full }
func (m Mode) rank() int {
	switch m {
	case Full:
		return 3
	case Read:
		return 2
	case Write:
		return 1
	default:
		return 0
	}
}

func Initial() IntegrationAccess { return IntegrationAccess{MCP: Blocked, Clients: map[string]Mode{}} }
func (a IntegrationAccess) Effective(tokenID string, mcpClient bool) Mode {
	m, ok := a.Clients[tokenID]
	if !ok {
		m = Write
	}
	if mcpClient && a.MCP.rank() < m.rank() {
		m = a.MCP
	}
	if m.rank() == 0 {
		return Blocked
	}
	return m
}

func (d Delivery) String() string { return "Delivery[mode=" + d.Mode + ", credentials=redacted]" }
