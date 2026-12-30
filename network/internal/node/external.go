package node

import (
	"slices"
	"time"

	"support.local/network/internal/control"
)

// External is an immutable view of the account service's latest rendezvous.
// When the control lease expires, cached local data stays readable, but a
// caller cannot open a new public operation from a stale advertisement.
func (n *Node) External() []control.ExternalBinding {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.ctx.Err() != nil || time.Now().After(n.validUntil) {
		return nil
	}
	return slices.Clone(n.external)
}
