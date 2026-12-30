package node

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"support.local/network/internal/control"
	"support.local/network/internal/identity"
	"support.local/network/internal/relay"
	"support.local/network/internal/route"
	"support.local/network/internal/transport"
)

type serviceKey struct {
	use     control.Use
	name    string
	version uint16
}
type linkKey struct {
	peer     string
	use      control.Use
	outgoing bool
	network  uint64
}
type flight struct {
	done    chan struct{}
	cancel  context.CancelFunc
	waiting int
	ice     *transport.ICE
	err     error
}
type lookup struct {
	done chan struct{}
	err  error
}
type Node struct {
	cfg             Config
	key             *identity.Credential
	ctx             context.Context
	cancel          context.CancelCauseFunc
	done            chan struct{}
	wg              sync.WaitGroup
	mu              sync.Mutex
	draining        bool
	self            control.Peer // immutable registration and transport identity
	published       control.Peer // current advertised endpoints and role, under mu
	peers           map[string]control.Peer
	external        []control.ExternalBinding
	listeners       map[serviceKey]*Listener
	conns           map[*Conn]struct{}
	pending         map[net.Conn]struct{}
	sockets         []net.Listener
	bindSequence    uint64
	pauseSequence   uint64
	pauseValue      bool
	bindPending     *control.Bindings
	bindNext        time.Time
	bindMu          sync.Mutex
	network         transport.Network
	links           map[*transport.ICE]linkKey
	byKey           map[linkKey]*flight
	signals         map[string]chan control.Signal
	seen            map[string]time.Time
	watchers        map[chan Event]bool
	history         history
	usage           traffic
	stats           Stats
	scores          map[string]route.Score
	cursor          uint64
	validUntil      time.Time
	checked         time.Time
	next            atomic.Uint64
	publication     control.Publishing
	resolving       *lookup
	nextLookup      time.Time
	resolvingRelay  *lookup
	checkRelayAfter time.Time
	poke            chan struct{}
}

func Open(ctx context.Context, c Config) (*Node, error) {
	if len(c.Listen) != 1 || c.Listen[0] != control.Support || c.Policy.Core || len(c.CarryKey) > 0 {
		return nil, control.ErrDenied
	}
	if c.LocalTCP && len(c.TCP) > 0 {
		return nil, control.ErrInvalid
	}
	if c.Control == nil || len(c.TCP) > 4 || c.Network.DisableTCP && len(c.TCP) > 0 {
		return nil, control.ErrInvalid
	}
	c.Listen = slices.Clone(c.Listen)
	c.Network.Interfaces = slices.Clone(c.Network.Interfaces)
	c.Network.LocalPrefixes = slices.Clone(c.Network.LocalPrefixes)
	if c.Poll <= 0 {
		c.Poll = 2 * time.Second
	}
	if c.Setup <= 0 {
		c.Setup = 25 * time.Second
	}
	if c.Idle <= 0 {
		c.Idle = 90 * time.Second
	}
	if c.RelayDelay <= 0 {
		c.RelayDelay = 3 * time.Second
	}
	if c.Network.LAN {
		c.Network.STUN = ""
		c.Policy = control.Policy{}
		c.Network = c.Network.WithLocalInterfaces()
	}
	if c.Network.Loopback {
		c.Network.STUN = ""
	}
	if c.Credential == nil {
		k, e := identity.New(time.Now())
		if e != nil {
			return nil, e
		}
		c.Credential = k
	}
	life, stop := context.WithCancelCause(ctx)
	n := &Node{cfg: c, key: c.Credential, ctx: life, cancel: stop, done: make(chan struct{}), network: c.Network, stats: Stats{Network: 1},
		listeners: map[serviceKey]*Listener{}, peers: map[string]control.Peer{}, conns: map[*Conn]struct{}{}, pending: map[net.Conn]struct{}{},
		links: map[*transport.ICE]linkKey{}, byKey: map[linkKey]*flight{}, signals: map[string]chan control.Signal{}, seen: map[string]time.Time{}, watchers: map[chan Event]bool{}, scores: map[string]route.Score{}, poke: make(chan struct{}, 1)}
	ok := false
	defer func() {
		if !ok {
			stop(ErrClosed)
			for _, l := range n.sockets {
				l.Close()
			}
			if n.self.Epoch != 0 {
				n.leave()
			}
		}
	}()
	h := control.Hello{CarryKey: slices.Clone(c.CarryKey), Key: c.Credential.Public, Listen: c.Listen, Policy: c.Policy, ICE: !c.Network.DisableICE, LAN: c.Network.LAN}
	if !c.Network.LAN && c.Routing != nil {
		h.Policy = c.Routing()
	}
	candidates := c.TCP
	if c.LocalTCP {
		candidates = c.Network.LocalTCP()
		n.bindNext = time.Now().Add(interfacePoll)
	}
	for _, ep := range candidates {
		addr, e := netip.ParseAddrPort(ep)
		if e != nil || !c.Network.Allowed(addr.Addr()) {
			return nil, transport.ErrBadCandidate
		}
		l, e := new(net.ListenConfig).Listen(ctx, "tcp", ep)
		if e != nil {
			if c.LocalTCP {
				continue
			}
			return nil, e
		}
		n.sockets = append(n.sockets, l)
		h.TCP = append(h.TCP, l.Addr().(*net.TCPAddr).AddrPort())
	}
	enroll := control.Request{Action: "register", Hello: &h, Replace: c.Previous}
	r, e := n.call(ctx, enroll)
	// A transport interruption may have lost the acknowledgement of a
	// committed registration. Reconcile once without rotating the key,
	// port or expected predecessor. Never repeat a business operation.
	if ctx.Err() == nil && (errors.Is(e, control.ErrUnavailable) || errors.Is(e, context.DeadlineExceeded)) {
		r, e = n.call(ctx, enroll)
	}
	if e != nil {
		return nil, e
	}
	if r.Self == nil || !r.Self.Key.Same(h.Key) || r.Self.Epoch == 0 || r.Self.ID == "" || r.Until <= time.Now().Unix() {
		return nil, identity.ErrMismatch
	}
	n.self = *r.Self
	n.published = *r.Self
	ok = true
	n.apply(r)
	for _, l := range n.sockets {
		n.start(func() { n.listenTCP(l) })
	}
	n.start(n.watch)
	go n.shutdown()
	return n, nil
}
func (n *Node) startLocked(fn func()) {
	n.wg.Add(1)
	go func() { defer n.wg.Done(); fn() }()
}
func (n *Node) start(fn func()) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.ctx.Err() != nil {
		return false
	}
	n.startLocked(fn)
	return true
}
func (n *Node) Self() control.Peer {
	n.mu.Lock()
	defer n.mu.Unlock()
	v := clone(n.published)
	return v
}
func clone(p control.Peer) control.Peer {
	p.Key.DER = slices.Clone(p.Key.DER)
	p.CarryKey = slices.Clone(p.CarryKey)
	if p.PublicRoute != nil {
		v := *p.PublicRoute
		p.PublicRoute = &v
	}
	p.Listen = slices.Clone(p.Listen)
	p.TCP = slices.Clone(p.TCP)
	a := map[control.Use]uint64{}
	for k, v := range p.Access {
		a[k] = v
	}
	p.Access = a
	return p
}
func (n *Node) Peers() []control.Peer {
	n.mu.Lock()
	defer n.mu.Unlock()
	var out []control.Peer
	for _, p := range n.peers {
		out = append(out, clone(p))
	}
	return out
}
func (n *Node) peer(ref string) (control.Peer, bool) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.ctx.Err() != nil || time.Now().After(n.validUntil) {
		return control.Peer{}, false
	}
	for _, p := range n.peers {
		if p.Ref() == ref || p.Key.Alias == ref {
			return p, true
		}
	}
	return control.Peer{}, false
}
func (n *Node) Resolve(ctx context.Context, device string, u control.Use) (control.Peer, error) {
	if device == "" || u.Class() == "" {
		return control.Peer{}, control.ErrInvalid
	}
	p, ok := n.peer(device)
	if !ok {
		if e := n.refresh(ctx, true); e != nil {
			return control.Peer{}, e
		}
		p, ok = n.peer(device)
		if !ok {
			return p, control.ErrOffline
		}
	}
	if p.Access[u] == 0 {
		return control.Peer{}, ErrDenied
	}
	if !p.Offers(u) {
		return control.Peer{}, ErrUnsupported
	}
	return clone(p), nil
}
func (n *Node) Done() <-chan struct{} { return n.done }
func (n *Node) Err() error            { return context.Cause(n.ctx) }
func (n *Node) Close() error          { n.cancel(ErrClosed); <-n.done; return nil }

func (n *Node) leave() {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, _ = n.call(ctx, control.Request{Action: "leave"})
}
func (n *Node) shutdown() {
	<-n.ctx.Done()
	n.mu.Lock()
	n.draining = true
	var conns []*Conn
	for c := range n.conns {
		conns = append(conns, c)
	}
	var active []net.Conn
	for c := range n.pending {
		active = append(active, c)
	}
	var pcs []*transport.ICE
	for pc := range n.links {
		pcs = append(pcs, pc)
	}
	sockets := n.sockets
	n.sockets = nil
	n.mu.Unlock()
	for _, l := range sockets {
		l.Close()
	}
	for _, c := range active {
		c.SetDeadline(time.Now())
		c.Close()
	}
	for _, c := range conns {
		c.close("node")
	}
	for _, pc := range pcs {
		pc.Close()
	}
	n.wg.Wait()
	n.leave()
	close(n.done)
}
func (n *Node) networkState() (transport.Network, uint64) {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.network, n.stats.Network
}

// NetworkChanged invalidates old ICE candidates. Hard restrictions stop
// existing streams immediately. A LAN/public policy change needs fresh
// registration and cannot be applied by implicitly broadening a session.
func (n *Node) NetworkChanged(interfaces []string, hard bool) {
	n.mu.Lock()
	n.stats.Network++
	clear(n.scores)
	e := n.stats.Network
	if interfaces != nil {
		n.network.Interfaces = slices.Clone(interfaces)
	}
	if n.network.LAN {
		n.network = n.network.WithLocalInterfaces()
	}
	var pcs []*transport.ICE
	var streams []*Conn
	if hard || n.network.LAN || len(interfaces) > 0 {
		for pc := range n.links {
			pcs = append(pcs, pc)
		}
		for c := range n.conns {
			streams = append(streams, c)
		}
	}
	n.mu.Unlock()
	for _, c := range streams {
		c.close("network")
	}
	for _, p := range pcs {
		p.Close()
	}
	if n.cfg.LocalTCP {
		n.refreshSockets(true)
	}
	n.emit(Event{Stage: "network", Outcome: "changed", Epoch: e})
	n.wakeup()
}
func (n *Node) RevokeService(use control.Use, name string) {
	n.mu.Lock()
	var drop []*Listener
	for k, v := range n.listeners {
		if k.name == name && k.use == use {
			drop = append(drop, v)
		}
	}
	n.mu.Unlock()
	for _, l := range drop {
		l.Close()
	}
}
func endpoint(p control.Peer) relay.Endpoint {
	return relay.Endpoint{Alias: p.Key.Alias, Epoch: p.Epoch}
}
