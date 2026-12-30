package node

import (
	"context"
	"time"

	"support.local/network/internal/control"
	"support.local/network/internal/identity"
	"support.local/network/internal/route"
	"support.local/network/internal/wire"
)

// ProbeDirect authenticates a new transport and checks the exact service. It
// cannot join a relay or invoke a handler. A success is not a delivery receipt.
func (n *Node) ProbeDirect(ctx context.Context, t Target) (out PathInfo, err error) {
	if t.Use != control.Support || t.Version != 1 || t.Service != "support.session" {
		return out, control.ErrInvalid
	}
	n.mu.Lock()
	if n.draining || n.ctx.Err() != nil {
		n.mu.Unlock()
		return out, ErrClosed
	}
	n.wg.Add(1)
	network := n.stats.Network
	n.mu.Unlock()
	defer n.wg.Done()
	start := time.Now()
	checking, stop := context.WithTimeout(ctx, min(6*time.Second, n.cfg.Setup))
	defer stop()
	flow := n.next.Add(1)
	checking = traced(checking, flow, "probe")
	cancel := context.AfterFunc(n.ctx, stop)
	defer cancel()
	defer func() {
		why, _ := category(err)
		outcome := "ok"
		if err != nil {
			outcome = "unavailable"
		}
		n.emit(Event{Flow: flow, Stage: "probe", Kind: "direct", Outcome: outcome, Reason: why, Epoch: network, Legs: out.Legs, Elapsed: time.Since(start)})
	}()
	peer, e := n.Resolve(checking, t.Device, t.Use)
	if e != nil {
		return out, e
	}
	p, e := n.direct(checking, peer, t.Use)
	if e != nil {
		return out, e
	}
	defer closePath(p)
	finish := deadline(checking, p.conn, n.cfg.Setup)
	defer finish()
	q := opening{V: 1, Kind: "probe", Attempt: p.info.Attempt, From: n.self.Key.Alias, To: peer.Key.Alias, SourceEpoch: n.self.Epoch,
		TargetEpoch: peer.Epoch, Use: t.Use, Service: t.Service, Version: t.Version, Grant: peer.Access[t.Use]}
	if e = wire.Write(p.conn, q); e != nil {
		return out, e
	}
	var got opening
	if e = wire.Read(p.conn, &got); e != nil {
		return out, e
	}
	if got.Kind == "reject" {
		if got.Reason == "unsupported" {
			return out, ErrUnsupported
		}
		return out, ErrDenied
	}
	q.Kind = "alive"
	if got != q {
		return out, identity.ErrMismatch
	}
	current, ok := n.peer(peer.Key.Alias)
	if !ok || current.Epoch != peer.Epoch || current.Access[t.Use] != q.Grant {
		return out, ErrDenied
	}
	if _, epoch := n.networkState(); epoch != network || p.info.Network != network {
		return out, control.ErrConflict
	}
	if checking.Err() != nil {
		return out, checking.Err()
	}
	p.info.Connected = time.Now()
	p.info.Setup = time.Since(start)
	return p.info, nil
}

// CheckProgress is advisory. Silence from an agent waiting for user input is
// not network backpressure. Callers with a queued transfer may request a check
// without cancelling its original stream or resubmitting any application data.
func (c *Conn) CheckProgress(ctx context.Context, pending, localBlocked bool, rtt time.Duration) (bool, error) {
	if c.peer.Direction != "out" || c.peer.Use == control.Relay || c.ctx.Err() != nil {
		return false, ErrClosed
	}
	if !route.Due(pending, localBlocked, c.LastProgress(), rtt, time.Now()) || !c.checking.CompareAndSwap(false, true) {
		return false, nil
	}
	defer c.checking.Store(false)
	now := time.Now()
	if last := c.lastCheck.Load(); last != 0 && now.Sub(time.Unix(0, last)) < max(10*time.Second, rtt*4) {
		return false, nil
	}
	c.lastCheck.Store(now.UnixNano())
	t := Target{Device: c.peer.Alias, Use: c.peer.Use, Version: c.peer.Version, Service: c.peer.Service}
	sub, stop := context.WithCancel(ctx)
	defer stop()
	cleanup := context.AfterFunc(c.ctx, stop)
	defer cleanup()
	_, e := c.n.ProbeDirect(sub, t)
	return true, e
}
