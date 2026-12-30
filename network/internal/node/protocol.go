package node

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"slices"
	"strings"
	"time"

	"support.local/network/internal/control"
	"support.local/network/internal/identity"

	"support.local/network/internal/transport"
	"support.local/network/internal/wire"
)

// Neither ALPN nor SNI contains the business name or account.
const alpn = "mossnet/1"

type opening struct {
	V                               int    `json:"v"`
	Kind                            string `json:"kind"`
	Attempt, From, To               string
	SourceEpoch, TargetEpoch, Grant uint64
	Via, Reservation                string
	Use                             control.Use
	Service                         string
	Version                         uint16
	Reason                          string `json:"reason,omitempty"`
}
type path struct {
	conn             net.Conn
	info             PathInfo
	via, reservation string
}

func (n *Node) clientTLS(ctx context.Context, raw net.Conn, p control.Peer) (net.Conn, error) {
	cfg, e := n.key.Client(p.Key, alpn)
	if e != nil {
		return nil, e
	}
	// Preselect the single trusted client leaf for inbound TCP. The hint
	// is a random per-instance alias, carries no service, device or owner,
	// and never substitutes for the subsequent certificate proof.
	if _, tcp := raw.(*net.TCPConn); tcp {
		cfg.NextProtos = append(cfg.NextProtos, "mn-peer-"+n.key.Public.Alias)
	}
	c := tls.Client(raw, cfg)
	if e = c.HandshakeContext(ctx); e != nil {
		var cert *tls.CertificateVerificationError
		if errors.As(e, &cert) {
			return nil, identity.ErrMismatch
		}
		return nil, e
	}
	return c, nil
}
func (n *Node) serverTLS(ctx context.Context, raw net.Conn, expected control.Peer) (net.Conn, control.Peer, error) {
	var cfg *tls.Config
	var err error
	if expected.Epoch != 0 {
		cfg, err = n.key.Server([]identity.Public{expected.Key}, alpn)
		if err != nil {
			return nil, expected, err
		}
	} else {
		// Do not contact S on socket accept. An incomplete handshake or a
		// legacy scanner should consume no account traffic whatsoever.
		cfg = &tls.Config{MinVersion: tls.VersionTLS13, GetConfigForClient: func(h *tls.ClientHelloInfo) (*tls.Config, error) {
			if h.ServerName != n.key.Public.Name() || len(h.SupportedProtos) != 2 || h.SupportedProtos[0] != alpn ||
				!slices.Contains(h.SupportedVersions, uint16(tls.VersionTLS13)) {
				return nil, identity.ErrMismatch
			}
			alias, ok := strings.CutPrefix(h.SupportedProtos[1], "mn-peer-")
			if !ok || !identity.ValidID(alias) {
				return nil, identity.ErrMismatch
			}
			p, e := n.tcpIdentity(h.Context(), alias)
			if e != nil {
				return nil, e
			}
			expected = p
			// RequireAndVerifyClientCert and the second exact leaf check
			// are shared with ICE and the inner connection through a relay.
			return n.key.Server([]identity.Public{p.Key}, alpn)
		}}
	}
	c := tls.Server(raw, cfg)
	if err = c.HandshakeContext(ctx); err != nil {
		return nil, expected, err
	}
	return c, expected, nil
}
func (n *Node) listenTCP(l net.Listener) {
	for {
		raw, e := l.Accept()
		if e != nil {
			return
		}
		network, epoch := n.networkState()
		if !network.AllowsPeer(raw.RemoteAddr()) || !network.Owns(raw.LocalAddr()) {
			raw.Close()
			continue
		}
		n.incoming(raw, transport.TCPInfo(raw), control.Peer{}, "", epoch)
	}
}
func (n *Node) incoming(raw net.Conn, leg transport.Leg, expected control.Peer, u control.Use, epoch uint64) {
	n.mu.Lock()
	if n.ctx.Err() != nil || n.draining || epoch != n.stats.Network || len(n.pending) >= 64 {
		n.mu.Unlock()
		raw.Close()
		return
	}
	n.pending[raw] = struct{}{}
	n.startLocked(func() {
		defer func() { n.mu.Lock(); delete(n.pending, raw); n.mu.Unlock() }()
		ctx, cancel := context.WithTimeout(n.ctx, n.cfg.Setup)
		defer cancel()
		p := path{conn: raw, info: PathInfo{Network: epoch, Kind: "direct", Legs: [2]transport.Leg{leg}}}
		if e := n.receive(ctx, p, expected, u); e != nil {
			_ = raw.SetDeadline(time.Now())
			raw.Close()
			if n.ctx.Err() == nil {
				n.failure("accept", leg.Kind, epoch, e)
			}
		}
	})
	n.mu.Unlock()
}
func (n *Node) track(c *Conn) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.ctx.Err() != nil || n.draining || n.stats.Network != c.path.Network || time.Now().After(n.validUntil) {
		return ErrClosed
	}
	p := n.peers[c.peer.Alias]
	if p.Epoch != c.peer.Epoch || p.Access[c.peer.Use] != c.peer.Grant || c.peer.Grant == 0 {
		return ErrDenied
	}
	if c.via != "" && n.peers[c.via].Access[control.Relay] == 0 {
		return ErrDenied
	}
	if c.listener != nil {
		select {
		case <-c.listener.closed:
			return ErrClosed
		default:
		}
	}
	if len(n.conns) >= 256 {
		return control.ErrBusy
	}
	n.conns[c] = struct{}{}
	n.stats.Opened++
	return nil
}
func (n *Node) wrap(p path, info PeerInfo, l *Listener) (*Conn, error) {
	p.info.Connected = time.Now()
	if p.info.Flow == 0 {
		p.info.Flow = p.info.Epoch
	}
	ctx, cancel := context.WithCancel(n.ctx)
	c := &Conn{Conn: p.conn, n: n, peer: info, path: p.info, ctx: ctx, cancel: cancel, listener: l, via: p.via}
	c.last.Store(time.Now().UnixNano())
	if e := n.track(c); e != nil {
		cancel()
		return nil, e
	}
	n.emit(Event{Flow: p.info.Flow, Network: p.info.Network, Stage: "open", Outcome: "accepted", Kind: p.info.Kind, Legs: p.info.Legs, Epoch: p.info.Epoch, Elapsed: p.info.Setup})
	return c, nil
}
func (n *Node) receive(ctx context.Context, via path, expected control.Peer, use control.Use) error {
	start := time.Now()
	c, p, e := n.serverTLS(ctx, via.conn, expected)
	if e != nil {
		return e
	}
	finish := deadline(ctx, c, n.cfg.Setup)
	var o opening
	if e = wire.Read(c, &o); e != nil {
		finish()
		return e
	}
	deny := func(why string, e error) error {
		_ = wire.Write(c, opening{V: 1, Kind: "reject", Reason: why})
		finish()
		return e
	}
	if o.Use == control.Relay && p.Access[o.Use] != o.Grant && o.Grant > 0 && o.From == p.Key.Alias && o.To == n.self.Key.Alias {
		// A former business-only peer may arrive on a new operator grant.
		var now control.Peer
		if err := n.refreshHint(ctx, func() bool {
			peer, ok := n.peer(p.Key.Alias)
			now = peer
			return ok && now.Key.Same(p.Key) && now.Epoch == p.Epoch && now.Access[o.Use] == o.Grant
		}); err != nil {
			return deny("denied", ErrDenied)
		}
		p = now
	}
	probe := o.Kind == "probe" && via.via == "" && o.Use != control.Relay
	if o.V != 1 || (o.Kind != "open" && !probe) || o.Reason != "" || !identity.ValidID(o.Attempt) || o.To != n.self.Key.Alias || o.From != p.Key.Alias || o.SourceEpoch != p.Epoch || o.TargetEpoch != n.self.Epoch ||
		use != "" && use != o.Use || via.info.Attempt != "" && o.Attempt != via.info.Attempt || o.Via != via.via || o.Reservation != via.reservation || o.Grant == 0 || !n.self.Offers(o.Use) || p.Access[o.Use] != o.Grant {
		return deny("denied", ErrDenied)
	}
	info := PeerInfo{ID: p.ID, Platform: p.Platform, Alias: p.Key.Alias, Direction: "in", Use: o.Use, Service: o.Service, Version: o.Version, Epoch: p.Epoch, Grant: o.Grant}
	via.conn = c
	via.info.Attempt = o.Attempt
	via.info.Epoch = n.next.Add(1)
	via.info.Setup = time.Since(start)
	var l *Listener
	if o.Use != control.Support {
		return deny("denied", ErrDenied)
	} else {
		n.mu.Lock()
		l = n.listeners[serviceKey{o.Use, o.Service, o.Version}]
		n.mu.Unlock()
		if l == nil {
			return deny("unsupported", ErrUnsupported)
		}
		if !l.service.Allow(info) {
			return deny("denied", ErrDenied)
		}
	}
	if probe {
		// This request is consumed before queueing any stream. It may verify
		// admission but must never dispatch a business request or reserve C.
		n.mu.Lock()
		current := n.peers[p.Key.Alias]
		ready := !n.draining && n.ctx.Err() == nil && time.Now().Before(n.validUntil) &&
			n.stats.Network == via.info.Network && current.Epoch == p.Epoch &&
			current.Access[o.Use] == o.Grant && n.listeners[serviceKey{o.Use, o.Service, o.Version}] == l
		n.mu.Unlock()
		if !ready {
			return deny("denied", ErrDenied)
		}
		o.Kind = "alive"
		err := wire.Write(c, o)
		finish()
		_ = c.Close()
		return err
	}
	stream, e := n.wrap(via, info, l)
	if e != nil {
		return deny("denied", e)
	}
	o.Kind = "accept"
	e = wire.Write(c, o)
	finish()
	if e != nil {
		stream.close("handshake")
		return e
	}
	if l.service.Handle != nil {
		if !n.start(func() { defer stream.Close(); l.service.Handle(stream.ctx, stream) }) {
			stream.close("drain")
		}
		return nil
	}
	select {
	case l.queue <- stream:
		return nil
	case <-l.closed:
	case <-stream.ctx.Done():
	case <-ctx.Done():
	}
	stream.close("accept")
	return ErrClosed
}
func (n *Node) confirm(ctx context.Context, p path, target control.Peer, t Target) (*Conn, error) {
	begin := time.Now()
	o := opening{V: 1, Kind: "open", Attempt: p.info.Attempt, From: n.self.Key.Alias, To: target.Key.Alias,
		SourceEpoch: n.self.Epoch, TargetEpoch: target.Epoch, Use: t.Use, Service: t.Service, Version: t.Version, Grant: target.Access[t.Use],
		Via: p.via, Reservation: p.reservation}
	finish := deadline(ctx, p.conn, n.cfg.Setup)
	defer finish()
	if e := wire.Write(p.conn, o); e != nil {
		return nil, e
	}
	var resp opening
	if e := wire.Read(p.conn, &resp); e != nil {
		return nil, e
	}
	if resp.Kind == "reject" {
		if resp.Reason == "unsupported" {
			return nil, ErrUnsupported
		}
		return nil, ErrDenied
	}
	o.Kind = "accept"
	if resp != o {
		return nil, identity.ErrMismatch
	}
	info := PeerInfo{ID: target.ID, Platform: target.Platform, Alias: target.Key.Alias, Direction: "out", Use: o.Use, Service: o.Service, Version: o.Version, Epoch: target.Epoch, Grant: o.Grant}
	p.info.Handshake = time.Since(begin)
	c, err := n.wrap(p, info, nil)
	if err == nil && p.via != "" {
		n.mu.Lock()
		if n.stats.Network == p.info.Network && n.peers[p.via].Access[control.Relay] != 0 {
			r := n.scores[p.via]
			r.Successes++
			r.Failures = 0
			if r.RTT > 0 {
				r.RTT = (3*r.RTT + p.info.Handshake) / 4
			} else {
				r.RTT = p.info.Handshake
			}
			n.scores[p.via] = r
		}
		n.mu.Unlock()
	}
	return c, err
}
