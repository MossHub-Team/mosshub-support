package node

import (
	"support.local/network/internal/control"
)

// An opted-in public service has a distinct ledger row, ticket revision and
// lifecycle. It neither replaces nor delegates authority to the private core.
func (n *Node) localPolicy() control.Policy {
	if !n.self.LAN && n.cfg.Routing != nil {
		return n.cfg.Routing()
	}
	return n.self.Policy
}
func (n *Node) updatePublishing(q *control.Request) {
	if n.self.LAN || n.cfg.Routing == nil {
		return
	}
	p := n.localPolicy()
	offer := ""
	n.mu.Lock()
	if n.publication.Sequence == 0 || n.publication.ListingID != offer || *n.publication.Policy != p {
		n.publication = control.Publishing{Sequence: n.publication.Sequence + 1, ListingID: offer, Policy: &p}
	}
	if n.published.PublicOffer != offer || n.published.Policy != p || n.publication.Sequence > 1 {
		v := n.publication
		q.Publishing = &v
	}
	n.mu.Unlock()
}
