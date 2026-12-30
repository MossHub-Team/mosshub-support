package node

import (
	"context"
	"net"
	"time"

	"support.local/network/internal/control"
	"support.local/network/internal/identity"
	"support.local/network/internal/transport"
)

func (n *Node) makeICE(p control.Peer, k linkKey) (*transport.ICE, error) {
	network, epoch := n.networkState()
	if !p.ICE || epoch != k.network {
		return nil, transport.ErrNoPair
	}
	if p.LAN && !network.LAN {
		network.LAN = true
		network.STUN = ""
		network = network.WithLocalInterfaces()
	}
	pc, e := transport.NewICE(n.self.Key.Alias, p.Key.Alias, network,
		func(raw net.Conn, l transport.Leg) { n.incoming(raw, l, p, k.use, epoch) },
		func(l transport.Leg) {
			n.emit(Event{Stage: "ice_pair", Outcome: "selected", Kind: "ice", Legs: [2]transport.Leg{l}, Epoch: epoch})
		})
	if e != nil {
		return nil, e
	}
	n.mu.Lock()
	if n.ctx.Err() != nil || n.draining || len(n.links) >= 64 || n.stats.Network != epoch {
		n.mu.Unlock()
		pc.Close()
		return nil, control.ErrBusy
	}
	n.links[pc] = k
	n.startLocked(func() {
		select {
		case <-pc.Done():
		case <-n.ctx.Done():
			pc.Close()
		}
		n.mu.Lock()
		delete(n.links, pc)
		if f := n.byKey[k]; f != nil && f.ice == pc {
			delete(n.byKey, k)
		}
		n.mu.Unlock()
	})
	n.mu.Unlock()
	return pc, nil
}
func (n *Node) answerICE(ctx context.Context, p control.Peer, s control.Signal) error {
	_, epoch := n.networkState()
	pc, e := n.makeICE(p, linkKey{p.Key.Alias, s.Use, false, epoch})
	if e != nil {
		return e
	}
	answer, e := pc.Answer(ctx, s.SDP)
	if e == nil {
		e = n.signal(ctx, p, s.ID, "answer", s.Use, answer, "")
	}
	if e == nil {
		e = pc.Wait(ctx)
	}
	if e != nil {
		pc.Close()
	}
	return e
}
func (n *Node) offerICE(ctx context.Context, p control.Peer, k linkKey) (*transport.ICE, error) {
	pc, e := n.makeICE(p, k)
	if e != nil {
		return nil, e
	}
	id := identity.ID()
	reply := make(chan control.Signal, 1)
	n.mu.Lock()
	n.signals[id] = reply
	n.mu.Unlock()
	sent := false
	defer func() {
		n.mu.Lock()
		delete(n.signals, id)
		n.mu.Unlock()
		if sent {
			n.retire(id)
		}
	}()
	sdp, e := pc.Offer(ctx)
	if e == nil {
		e = n.signal(ctx, p, id, "offer", k.use, sdp, "")
		sent = e == nil
	}
	if e == nil {
		n.wakeup()
		select {
		case <-ctx.Done():
			e = ctx.Err()
		case <-pc.Done():
			e = transport.ErrNoPair
		case s := <-reply:
			if s.From != p.Key.Alias || s.Use != k.use {
				e = control.ErrDenied
			} else {
				e = pc.Confirm(s.SDP)
			}
		}
	}
	if e == nil {
		e = pc.Wait(ctx)
	}
	if e != nil {
		pc.Close()
		return nil, e
	}
	return pc, nil
}
func (n *Node) hasICE(p control.Peer, u control.Use, epoch uint64) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	f := n.byKey[linkKey{p.Key.Alias, u, true, epoch}]
	return f != nil && f.ice != nil
}
func (n *Node) ice(ctx context.Context, p control.Peer, u control.Use) (net.Conn, transport.Leg, error) {
	_, epoch := n.networkState()
	k := linkKey{p.Key.Alias, u, true, epoch}
	n.mu.Lock()
	if n.ctx.Err() != nil || n.draining || ctx.Err() != nil || epoch != n.stats.Network {
		n.mu.Unlock()
		if ctx.Err() != nil {
			return nil, transport.Leg{}, ctx.Err()
		}
		return nil, transport.Leg{}, ErrClosed
	}
	f, found := n.byKey[k]
	if !found {
		if len(n.byKey) >= 64 {
			n.mu.Unlock()
			return nil, transport.Leg{}, control.ErrBusy
		}
		life, stop := context.WithTimeout(n.ctx, n.cfg.Setup)
		f = &flight{done: make(chan struct{}), cancel: stop}
		n.byKey[k] = f
		n.startLocked(func() {
			defer stop()
			pc, err := n.offerICE(life, p, k)
			n.mu.Lock()
			discard := n.byKey[k] != f || n.stats.Network != epoch || n.ctx.Err() != nil
			if pc != nil {
				select {
				case <-pc.Done():
					discard = true
				default:
				}
			}
			if discard && err == nil {
				err = transport.ErrNoPair
			}
			f.ice, f.err = pc, err
			if err != nil && n.byKey[k] == f {
				delete(n.byKey, k)
			}
			close(f.done)
			n.mu.Unlock()
			if discard && pc != nil {
				pc.Close()
			}
		})
	}
	f.waiting++
	n.mu.Unlock()
	defer func() {
		n.mu.Lock()
		defer n.mu.Unlock()
		f.waiting--
		if f.waiting == 0 && f.ice == nil && n.byKey[k] == f {
			delete(n.byKey, k)
			f.cancel()
		}
	}()
	select {
	case <-ctx.Done():
		return nil, transport.Leg{}, ctx.Err()
	case <-f.done:
	}
	if f.err != nil {
		return nil, transport.Leg{}, f.err
	}
	leg, e := f.ice.Leg()
	leg.Reused = found
	if e != nil {
		f.ice.Close()
		return nil, leg, e
	}
	c, e := f.ice.Open(ctx)
	// A cancelled stream open must not interrupt other streams on the
	// same ICE association. The PC lifetime owns transport failure.

	return c, leg, e
}

func deadline(ctx context.Context, c net.Conn, limit time.Duration) func() {
	when := time.Now().Add(limit)
	if t, ok := ctx.Deadline(); ok && t.Before(when) {
		when = t
	}
	_ = c.SetDeadline(when)
	wake := make(chan struct{})
	stop := context.AfterFunc(ctx, func() { _ = c.SetDeadline(time.Now()); close(wake) })
	return func() {
		if !stop() {
			<-wake
		}
		_ = c.SetDeadline(time.Time{})
	}
}
