package importvalue

import (
	"github.com/vibetable/vibetable/sidecar/internal/fieldchange"
	"github.com/vibetable/vibetable/sidecar/internal/query"
)

// NewWithQuery enables product upserts. Paste and scoped plugins provide explicit row modes.
func NewWithQuery(catalog *fieldchange.Catalog, port *query.Port) *Service {
	service := New(catalog)
	service.matcher = port.MatchCounts
	return service
}
