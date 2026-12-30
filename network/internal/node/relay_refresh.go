package node

import (
	"context"
	"support.local/network/internal/control"
	"support.local/network/internal/route"
	"time"
)

func (n *Node) canBridge(t Target, remote control.Peer) bool {
	if t.Routes.DirectOnly || t.Use == control.Relay || remote.LAN || n.self.LAN {
		return false
	}
	a, b := n.localPolicy(), remote.Policy
	if name := t.Routes.Manual; name != "" {
		return a.Manual == name && b.Manual == name
	}
	return a.Core && b.Core && t.Use.Class() == "self" || a.Public && b.Public || a.Manual != "" && a.Manual == b.Manual
}

func (n *Node) eligible(t Target, p control.Peer) []route.Option {
	peers := n.Peers()
	n.mu.Lock()
	defer n.mu.Unlock()
	v := n.self
	v.Policy = n.localPolicy()
	if t.Routes.Manual == "" && v.Policy.Manual != "" && p.Policy.Manual == v.Policy.Manual {
		t.Routes.Manual = v.Policy.Manual
	}
	return route.Select(v, p, t.Use, t.Routes, peers, n.scoresLocked())
}

// A just-resumed phone may be missing or known only by the previous
// registration. Resolve once per device, not per stream, and only after a
// failure in transport setup. The target grant and the business operation
// stay fixed. Never retry an already tried relay generation.
func (n *Node) newHops(ctx context.Context, t Target, remote control.Peer, tried []route.Option) ([]route.Option, error) {
	fresh := func() ([]route.Option, error) {
		current, ok := n.peer(remote.Key.Alias)
		if !ok || current.Epoch != remote.Epoch || !current.Key.Same(remote.Key) {
			return nil, control.ErrOffline
		}
		if current.Access[t.Use] == 0 || current.Access[t.Use] != remote.Access[t.Use] || !current.Offers(t.Use) {
			return nil, control.ErrDenied
		}
		var out []route.Option
	candidate:
		for _, o := range n.eligible(t, current) {
			for _, x := range tried {
				if x.Peer.Key.Alias == o.Peer.Key.Alias && x.Peer.Epoch == o.Peer.Epoch && x.Peer.Route == o.Peer.Route {
					continue candidate
				}
			}
			out = append(out, o)
		}
		// At most two different attempts including the original shortlist.
		return out[:min(len(out), max(0, 2-len(tried)))], nil
	}
	if v, e := fresh(); e != nil || len(v) > 0 {
		return v, e
	}
	n.mu.Lock()
	if n.ctx.Err() != nil || n.draining || ctx.Err() != nil {
		n.mu.Unlock()
		return nil, ErrClosed
	}
	q := n.resolvingRelay
	if q == nil {
		if time.Now().Before(n.checkRelayAfter) {
			n.mu.Unlock()
			return fresh()
		}
		q = &lookup{done: make(chan struct{})}
		n.resolvingRelay = q
		n.startLocked(func() {
			// Resolve provider candidates only after direct setup failed. No business request is replayed.
			p := n.localPolicy()
			if n.cfg.ResolveRelay != nil && (p.Public && remote.Policy.Public || p.Manual != "" && p.Manual == remote.Policy.Manual) {
				_ = n.cfg.ResolveRelay(n.ctx)
			}
			q.err = n.refresh(n.ctx, true)
			n.mu.Lock()
			n.checkRelayAfter = time.Now().Add(3 * time.Second)
			n.resolvingRelay = nil
			close(q.done)
			n.mu.Unlock()
		})
	}
	n.mu.Unlock()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-q.done:
		if q.err != nil {
			return nil, q.err
		}
		return fresh()
	}
}
