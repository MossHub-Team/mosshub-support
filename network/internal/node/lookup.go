package node

import (
	"context"
	"time"

	"support.local/network/internal/control"
	"support.local/network/internal/identity"
)

// Incoming TCP can arrive just before the next presence tick. A client hint
// can trigger a bounded, coalesced lookup, never add a certificate. There
// are no lookups for ordinary authenticated traffic or empty TCP probes.
func (n *Node) tcpIdentity(ctx context.Context, alias string) (control.Peer, error) {
	if err := n.refreshHint(ctx, func() bool { p, ok := n.peer(alias); return ok && p.Key.Alias == alias }); err != nil {
		return control.Peer{}, err
	}
	p, ok := n.peer(alias)
	if !ok || p.Key.Alias != alias {
		return control.Peer{}, identity.ErrMismatch
	}
	return p, nil
}

// Refresh once for the first authenticated arrival that beats a folded poll.
// Requests racing an older lookup can share one subsequent snapshot.
func (n *Node) refreshHint(ctx context.Context, known func() bool) error {
	if known() {
		return nil
	}
	for i := 0; i < 2; i++ {
		n.mu.Lock()
		if n.ctx.Err() != nil || n.draining {
			n.mu.Unlock()
			return ErrClosed
		}
		q := n.resolving
		earlier := q != nil
		if q == nil {
			q = &lookup{done: make(chan struct{})}
			n.resolving = q
			delay := time.Until(n.nextLookup)
			n.startLocked(func() {
				defer func() {
					n.mu.Lock()
					n.nextLookup = time.Now().Add(750 * time.Millisecond)
					n.resolving = nil
					close(q.done)
					n.mu.Unlock()
				}()
				if delay > 0 {
					select {
					case <-time.After(delay):
					case <-n.ctx.Done():
						q.err = ErrClosed
						return
					}
				}
				q.err = n.refresh(n.ctx, true)
			})
		}
		n.mu.Unlock()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-q.done:
		}
		if q.err != nil {
			return q.err
		}
		if known() {
			return nil
		}
		// One more lookup only if we joined an older in-flight snapshot.
		if !earlier || i > 0 {
			return identity.ErrMismatch
		}
	}
	return identity.ErrMismatch
}
