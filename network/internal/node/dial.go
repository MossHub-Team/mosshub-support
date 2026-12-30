package node

import (
	"context"
	"errors"
	"net"
	"time"

	"support.local/network/internal/control"
	"support.local/network/internal/identity"
	"support.local/network/internal/relay"
	"support.local/network/internal/route"
	"support.local/network/internal/transport"
)

type candidate func(context.Context) (path, error)
type result struct {
	path path
	err  error
}

func closePath(p path) {
	if p.conn != nil {
		_ = p.conn.SetDeadline(time.Now())
		_ = p.conn.Close()
	}
}

// Race transport setup, never business requests. No OPEN is sent on a
// losing stream to the business endpoint.
func (n *Node) race(ctx context.Context, jobs ...candidate) (path, error) {
	if len(jobs) == 0 {
		return path{}, transport.ErrNoPair
	}
	sub, stop := context.WithCancel(ctx)
	defer stop()
	done := make(chan result)
	for _, job := range jobs {
		if !n.start(func() {
			p, e := job(sub)
			select {
			case done <- result{p, e}:
			case <-sub.Done():
				closePath(p)
			}
		}) {
			return path{}, ErrClosed
		}
	}
	var last error
	for range jobs {
		select {
		case <-ctx.Done():
			return path{}, ctx.Err()
		case v := <-done:
			if v.err == nil {
				return v.path, nil
			}
			closePath(v.path)
			_, retry := category(v.err)
			if retry == "stop" {
				return path{}, v.err
			}
			last = errors.Join(last, v.err)
		}
	}
	return path{}, last
}
func (n *Node) direct(ctx context.Context, p control.Peer, u control.Use) (path, error) {
	if n.cfg.DirectAllowed != nil && !n.cfg.DirectAllowed(p, u) {
		return path{}, transport.ErrNoPair
	}
	nw, epoch := n.networkState()
	if p.LAN && !nw.LAN {
		nw.LAN = true
		nw.STUN = ""
		nw = nw.WithLocalInterfaces()
	}
	var jobs []candidate
	start := time.Now()
	makePath := func(c net.Conn, l transport.Leg) path {
		return path{conn: c, info: PathInfo{Flow: details(ctx).flow, Legs: [2]transport.Leg{l}, Network: epoch, Kind: "direct", Attempt: identity.ID(), Epoch: n.next.Add(1), Setup: time.Since(start)}}
	}
	tcpFailed := make(chan struct{})
	tryTCP := len(p.TCP) > 0 && !nw.DisableTCP
	if tryTCP {
		jobs = append(jobs, func(ctx context.Context) (path, error) {
			c, l, e := nw.DialTCP(ctx, p.TCP, func(ctx context.Context, raw net.Conn) (net.Conn, error) { return n.clientTLS(ctx, raw, p) })
			n.attempt(ctx, "tcp", l, e, start)
			if e != nil {
				if _, retry := category(e); retry != "stop" {
					close(tcpFailed)
				}
			}
			return makePath(c, l), e
		})
	}
	if p.ICE && !nw.DisableICE {
		jobs = append(jobs, func(ctx context.Context) (path, error) {
			// Keep local transfers off the signalling service. Cold ICE still
			// races a slow TCP address and starts immediately on refusal.
			if tryTCP && !n.hasICE(p, u, epoch) {
				select {
				case <-ctx.Done():
					return path{}, ctx.Err()
				case <-tcpFailed:
				case <-time.After(120 * time.Millisecond):
				}
			}
			raw, l, e := n.ice(ctx, p, u)
			var c net.Conn
			if e == nil {
				c, e = n.clientTLS(ctx, raw, p)
				if e != nil {
					raw.Close()
				}
			}
			n.attempt(ctx, "ice", l, e, start)
			return makePath(c, l), e
		})
	}
	return n.race(ctx, jobs...)
}
func (n *Node) attempt(ctx context.Context, kind string, l transport.Leg, e error, start time.Time) {
	why, retry := category(e)
	trace := details(ctx)
	outcome := "ready"
	if errors.Is(e, context.Canceled) {
		outcome = "abandoned"
	} else if e != nil {
		outcome = "failed"
	}
	n.emit(Event{Flow: trace.flow, Leg: trace.leg, RetryClass: retry, Kind: kind, Stage: "dial", Reason: why, Outcome: outcome, Legs: [2]transport.Leg{l}, Elapsed: time.Since(start)})
}
func (n *Node) via(ctx context.Context, target, c control.Peer, attempt string, a bool) (path, error) {
	start := time.Now()
	side := "b-c"
	if a {
		side = "a-c"
	}
	flow := details(ctx).flow
	ctx = traced(ctx, flow, side)
	outer, e := n.direct(ctx, c, control.Relay)
	if e != nil {
		return path{}, at(e, side, "dial", c.Route.Class)
	}
	leg, e := n.confirm(ctx, outer, c, Target{Use: control.Relay, Service: "relay", Version: 1})
	if e != nil {
		closePath(outer)
		return path{}, at(e, side, "admit", c.Route.Class)
	}
	t := relay.Ticket{ID: attempt, A: endpoint(n.self), B: endpoint(target), C: endpoint(c), Service: c.Route.Service, Revision: c.Route.Revision}
	if !a {
		t.A, t.B = t.B, t.A
	}
	receipt, e := relay.Join(ctx, leg, t, a)
	if e != nil {
		leg.close("join")
		return path{}, at(e, side, "join", c.Route.Class)
	}
	return path{conn: leg, via: c.Key.Alias, reservation: receipt.Reservation, info: PathInfo{Flow: flow, Kind: c.Route.Class, Legs: receipt.Legs, Epoch: n.next.Add(1), Network: outer.info.Network, Setup: time.Since(start), Attempt: attempt}}, nil
}
func (n *Node) receiveVia(ctx context.Context, p control.Peer, s control.Signal) error {
	c, ok := n.peer(s.Via)
	if !ok || s.Use == control.Relay || !n.localPolicy().Allows(c.Route, s.Use) || !p.Policy.Allows(c.Route, s.Use) || c.Access[control.Relay] == 0 {
		return ErrDenied
	}
	v, e := n.via(ctx, p, c, s.ID, false)
	if e != nil {
		return e
	}
	if e = n.receive(ctx, v, p, s.Use); e != nil {
		closePath(v)
	}
	return e
}
func (n *Node) relayPath(ctx context.Context, target control.Peer, u control.Use, c control.Peer) (path, error) {
	id := identity.ID()
	if e := n.signal(ctx, target, id, "invite", u, "", c.Key.Alias); e != nil {
		return path{}, at(e, "a-b", "signal", c.Route.Class)
	}
	defer n.retire(id)
	p, e := n.via(ctx, target, c, id, true)
	if e != nil {
		return path{}, e
	}
	tls, e := n.clientTLS(ctx, p.conn, target)
	if e != nil {
		closePath(p)
		return path{}, at(e, "a-b", "authenticate", c.Route.Class)
	}
	p.conn = tls
	return p, nil
}
func (n *Node) Dial(ctx context.Context, t Target) (*Conn, error) {
	if t.Use != control.Support || t.Version != 1 || t.Service != "support.session" {
		return nil, control.ErrInvalid
	}
	n.mu.Lock()
	if n.draining || n.ctx.Err() != nil {
		n.mu.Unlock()
		return nil, ErrClosed
	}
	n.wg.Add(1)
	n.mu.Unlock()
	defer n.wg.Done()
	overall, stop := context.WithTimeout(ctx, n.cfg.Setup)
	defer stop()
	cancel := context.AfterFunc(n.ctx, stop)
	defer cancel()
	start := time.Now()
	epoch := n.next.Add(1)
	overall = traced(overall, epoch, "direct")
	target, e := n.Resolve(overall, t.Device, t.Use)
	if e != nil {
		return nil, n.failure("resolve", "", epoch, e)
	}
	options := n.eligible(t, target)
	n.emit(Event{Flow: epoch, Stage: "dial", Outcome: "start", Epoch: epoch})
	failedDirect := make(chan struct{})
	direct := func(ctx context.Context) (path, error) {
		p, e := n.direct(ctx, target, t.Use)
		if e != nil {
			if _, retry := category(e); retry != "stop" {
				close(failedDirect)
			}
		}
		return p, e
	}
	jobs := []candidate{direct}
	if len(options) > 0 || n.canBridge(t, target) {
		jobs = append(jobs, func(ctx context.Context) (path, error) {
			var stagger <-chan time.Time
			if len(options) > 0 {
				stagger = time.After(n.cfg.RelayDelay)
			}
			select {
			case <-ctx.Done():
				return path{}, ctx.Err()
			case <-failedDirect:
			case <-stagger:
			}
			var e error
			if len(options) > 0 {
				var p path
				p, e = n.attemptHops(ctx, t, target, options, epoch)
				// On an explicit denial, a quota hit, or a failure after
				// admission the same operation is never replayed.
				if e == nil || len(options) >= 2 || !errors.Is(e, control.ErrOffline) {
					return p, e
				}
			}
			fresh, err := n.newHops(ctx, t, target, options)
			if err != nil {
				return path{}, err
			}
			if len(fresh) == 0 {
				if e != nil {
					return path{}, e
				}
				return path{}, route.ErrNoRelay
			}
			return n.attemptHops(ctx, t, target, fresh, epoch)
		})
	}
	p, e := n.race(overall, jobs...)
	if e != nil {
		return nil, n.failure("dial", "", epoch, e)
	}
	p.info.Setup = time.Since(start)
	c, e := n.confirm(overall, p, target, t)
	if e != nil {
		closePath(p)
		return nil, n.failure("open", p.info.Kind, epoch, at(e, "a-b", "open", p.info.Kind))
	}
	return c, nil
}

func (n *Node) attemptHops(ctx context.Context, t Target, target control.Peer, options []route.Option, epoch uint64) (path, error) {
	var last error
	for i, o := range options {
		if ctx.Err() != nil {
			return path{}, ctx.Err()
		}
		d := 20 * time.Second
		if end, ok := ctx.Deadline(); ok {
			d = min(d, time.Until(end)/time.Duration(len(options)-i))
		}
		trial, cancel := context.WithTimeout(ctx, d)
		ts := time.Now()
		p, e := n.relayPath(trial, target, t.Use, o.Peer)
		cancel()
		if e == nil {
			return p, nil
		}
		why, retry := category(e)
		leg, stage, _ := locate(e)
		if stage == "" {
			stage = "join"
		}
		outcome := "failed"
		if ctx.Err() == nil {
			n.mu.Lock()
			if p, ok := n.peers[o.Peer.Key.Alias]; ok && p.Route == o.Peer.Route {
				r := n.scores[o.Peer.Key.Alias]
				r.Failures++
				n.scores[o.Peer.Key.Alias] = r
			}
			n.mu.Unlock()
		} else {
			outcome = "abandoned"
		}
		n.emit(Event{Stage: stage, Leg: leg, Flow: epoch, RetryClass: retry, Kind: o.Peer.Route.Class, Outcome: outcome, Reason: why, Epoch: epoch, Elapsed: time.Since(ts)})
		if retry == "stop" {
			return path{}, e
		}
		last = e
	}
	return path{}, last
}
