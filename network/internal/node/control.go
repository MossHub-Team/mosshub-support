package node

import (
	"context"
	"errors"
	"time"

	"support.local/network/internal/control"
	"support.local/network/internal/identity"
	"support.local/network/internal/route"
	"support.local/network/internal/transport"
)

func (n *Node) call(ctx context.Context, q control.Request) (control.Reply, error) {
	q.V = control.Version
	if q.Action == "watch" || q.Action == "resolve" {
		n.updatePublishing(&q)
		n.mu.Lock()
		q.Bind = n.bindPending
		n.mu.Unlock()
	}
	if q.Action != "register" {
		q.Instance = n.key.Public.Alias
		q.Epoch = n.self.Epoch
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	r, e := n.cfg.Control.Call(ctx, q)
	n.noteControl(false, e)
	if e == nil && r.V != control.Version {
		return r, ErrUnsupported
	}
	if e == nil {
		n.ackBinding(q.Bind)
	}
	return r, e
}
func (n *Node) wakeup() {
	select {
	case n.poke <- struct{}{}:
	default:
	}
}
func (n *Node) refresh(ctx context.Context, full bool) error {
	n.mu.Lock()
	cursor := n.cursor
	n.mu.Unlock()
	action := "watch"
	if full {
		action = "resolve"
	}
	r, e := n.call(ctx, control.Request{Action: action, After: cursor})
	if e != nil {
		if errors.Is(e, control.ErrDenied) || errors.Is(e, control.ErrConflict) || errors.Is(e, identity.ErrExpired) {
			n.cancel(e)
		}
		return e
	}
	n.apply(r)
	return n.ctx.Err()
}
func (n *Node) Refresh(ctx context.Context) error { return n.refresh(ctx, true) }

// WithPresence folds a read-only versioned watch into a host's existing signed
// account poll. The caller supplies only the same authenticated transport,
// never the target identity. If the host stops, watch resumes on its own.
func (n *Node) WithPresence(ctx context.Context, invoke control.ClientFunc) error {
	n.mu.Lock()
	if n.ctx.Err() != nil || n.draining {
		n.mu.Unlock()
		return ErrClosed
	}
	q := control.Request{V: control.Version, Action: "watch", Instance: n.key.Public.Alias, Epoch: n.self.Epoch, After: n.cursor, Bind: n.bindPending}
	n.mu.Unlock()

	n.updatePublishing(&q)
	r, err := invoke(ctx, q)
	n.noteControl(true, err)
	if err != nil {
		if errors.Is(err, control.ErrDenied) || errors.Is(err, control.ErrConflict) {
			n.cancel(err)
		}
		return err
	}
	if r.V != control.Version {
		return ErrUnsupported
	}
	n.ackBinding(q.Bind)
	n.apply(r)
	return nil
}
func (n *Node) watch() {
	var failures uint
	for {
		n.mu.Lock()
		until := n.validUntil
		fast := len(n.signals) > 0
		n.mu.Unlock()
		if time.Until(n.key.Expires()) < time.Minute {
			n.cancel(identity.ErrExpired)
			return
		}
		wait := n.cfg.Poll
		if fast {
			wait = min(wait, 180*time.Millisecond)
		}
		if failures > 0 {
			wait = route.Backoff(failures - 1)
		}
		if time.Until(until) <= 0 {
			n.cancel(control.ErrOffline)
			return
		}
		select {
		case <-n.ctx.Done():
			return
		case <-time.After(min(wait, time.Until(until))):
			n.mu.Lock()
			recent := !fast && failures == 0 && time.Since(n.checked) < wait && time.Until(n.validUntil) > wait
			n.mu.Unlock()
			if recent {
				n.cleanup(time.Now())
				continue
			}
		case <-n.poke:
		}
		if time.Until(until) <= 0 {
			n.cancel(control.ErrOffline)
			return
		}
		ctx, cancel := context.WithDeadline(n.ctx, until)
		e := n.refresh(ctx, false)
		cancel()
		if e != nil {
			if n.ctx.Err() != nil {
				return
			}
			failures++
			n.failure("watch", "", 0, e)
		} else {
			failures = 0
		}
		n.cleanup(time.Now())
	}
}
func (n *Node) cleanup(now time.Time) {
	n.mu.Lock()
	check := n.cfg.LocalTCP && !n.network.Loopback && !n.draining && !now.Before(n.bindNext)
	if check {
		n.bindNext = now.Add(interfacePoll)
		n.startLocked(func() { n.refreshSockets(false) })
	}
	var idle []*transport.ICE
	var waiting []*Conn
	for c := range n.conns {
		if c.peer.Direction == "out" && c.peer.Use != control.Relay && c.writing.Load() > 0 && route.Due(true, false, c.LastProgress(), c.path.Handshake, now) {
			waiting = append(waiting, c)
		}
	}
	for k, t := range n.seen {
		if now.After(t) {
			delete(n.seen, k)
		}
	}
	for pc := range n.links {
		if pc.Idle(now, n.cfg.Idle) {
			idle = append(idle, pc)
		}
	}
	n.mu.Unlock()
	for _, c := range waiting {
		if c.writing.Load() > 0 {
			n.start(func() { _, _ = c.CheckProgress(n.ctx, c.writing.Load() > 0, false, c.path.Handshake) })
		}
	}
	for _, pc := range idle {
		pc.Close()
	}
}
func (n *Node) apply(r control.Reply) {
	n.mu.Lock()
	if r.Cursor < n.cursor || n.ctx.Err() != nil {
		n.mu.Unlock()
		return
	}
	n.checked = time.Now()
	if time.Unix(r.Until, 0).After(n.validUntil) {
		n.validUntil = time.Unix(r.Until, 0)
	}
	if !r.Changed {
		n.mu.Unlock()
		return
	}
	if r.Self == nil || r.Self.ID != n.self.ID || !r.Self.Key.Same(n.key.Public) || r.Self.Epoch != n.self.Epoch {
		n.mu.Unlock()
		n.cancel(identity.ErrMismatch)
		return
	}
	n.published = *r.Self
	fresh := make(map[string]control.Peer, len(r.Peers))
	for _, p := range r.Peers {
		if p.Epoch == 0 || p.Key.Alias == n.key.Public.Alias || !identity.ValidID(p.Key.Alias) {
			continue
		}
		fresh[p.Key.Alias] = p
	}
	old := n.peers
	n.peers = fresh
	n.external = nil
	for _, b := range r.External {
		p, ok := fresh[b.Alias]
		if ok && p.ID == "" && b.Grant != 0 && p.Access[b.Use] != 0 && b.Valid() {
			n.external = append(n.external, b)
		}
	}
	n.cursor = r.Cursor
	if !n.network.LAN && !n.network.Loopback && n.cfg.Network.STUN == "" && transport.ValidSTUN(r.STUN) {
		n.network.STUN = r.STUN
	}
	valid := func(alias string, u control.Use) bool {
		p, q := fresh[alias], old[alias]
		return p.Epoch != 0 && p.Epoch == q.Epoch && p.Key.Same(q.Key) && p.Access[u] != 0 && p.Access[u] == q.Access[u]
	}
	var expired []*Conn
	var gone []*transport.ICE
	for c := range n.conns {
		if !valid(c.peer.Alias, c.peer.Use) || c.via != "" && !valid(c.via, control.Relay) {
			expired = append(expired, c)
		}
	}
	for pc, k := range n.links {
		if !valid(k.peer, k.use) {
			gone = append(gone, pc)
		}
	}
	for a := range old {
		if !valid(a, control.Relay) {
			delete(n.scores, a)
		}
	}
	n.mu.Unlock()
	for _, c := range expired {
		c.close("revoked")
	}
	for _, pc := range gone {
		pc.Close()
	}
	for _, s := range r.Signals {
		n.handleSignal(s)
	}
}

func (n *Node) signal(ctx context.Context, p control.Peer, id, kind string, u control.Use, sdp, via string) error {
	s := control.Signal{Kind: kind, ID: id, From: n.self.Key.Alias, To: p.Key.Alias, Use: u, Epoch: n.self.Epoch, RemoteEpoch: p.Epoch, Grant: p.Access[u], SDP: sdp, Via: via, Issued: time.Now().Unix()}
	if e := s.Sign(n.key); e != nil {
		return e
	}
	_, err := n.call(ctx, control.Request{Action: "send", Signal: &s})
	return err
}
func (n *Node) retire(id string) {
	n.start(func() {
		ctx, cancel := context.WithTimeout(n.ctx, 3*time.Second)
		defer cancel()
		_, _ = n.call(ctx, control.Request{Action: "close", Close: id})
	})
}
func (n *Node) handleSignal(s control.Signal) {
	p, ok := n.peer(s.From)
	if !ok || s.To != n.self.Key.Alias || s.RemoteEpoch != n.self.Epoch || s.Grant == 0 || p.Access[s.Use] != s.Grant || s.Verify(p, time.Now()) != nil {
		return
	}
	n.mu.Lock()
	if n.ctx.Err() != nil || n.draining || !identity.ValidID(s.ID) {
		n.mu.Unlock()
		return
	}
	if s.Kind == "answer" {
		if c := n.signals[s.ID]; c != nil {
			select {
			case c <- s:
			default:
			}
		}
		n.mu.Unlock()
		return
	}
	if _, ok := n.seen[s.ID]; ok || len(n.seen) >= 512 || !n.self.Offers(s.Use) {
		n.mu.Unlock()
		return
	}
	n.seen[s.ID] = time.Now().Add(2 * control.OfferLife)
	n.mu.Unlock()
	n.start(func() {
		ctx, cancel := context.WithTimeout(n.ctx, n.cfg.Setup)
		defer cancel()
		flow := n.next.Add(1)
		ctx = traced(ctx, flow, "peer")
		var e error
		switch s.Kind {
		case "offer":
			e = n.answerICE(ctx, p, s)
		case "invite":
			e = n.receiveVia(ctx, p, s)
		default:
			e = control.ErrInvalid
		}
		if errors.Is(e, control.ErrRetired) {
			n.emit(Event{Stage: s.Kind, Kind: "inbound", Outcome: "abandoned", Reason: "retired"})
		} else if e != nil && n.ctx.Err() == nil {
			n.failure(s.Kind, "inbound", flow, e)
		}
	})
}
