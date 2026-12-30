package sdk

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"sync"
	"time"

	"support.local/network/internal/control"
	"support.local/network/internal/identity"
	"support.local/network/internal/node"
	"support.local/network/internal/relay"
	"support.local/network/internal/route"
	"support.local/network/internal/transport"
	"support.local/network/internal/wire"
)

// SupportConfig belongs to one already accepted support room. The Client
// authenticates each request with the host's existing support session.
// No personal directory, paired membership, identity key or service is opened.
type SupportConfig struct {
	Control    control.Client
	Room       string
	Generation uint64
	Staff      bool
	Policy     control.Policy
	// Routing is the current device preference, without a personal core.
	// It is consulted at every change of the advertised policy.
	Routing func() control.Policy
	Network transport.Network
	// Hosts may narrow candidate selection, e.g. for restricted networks.
	DirectAllowed func(control.Peer, control.Use) bool
}

func supportPolicy(p preference) control.Policy {
	if p.DirectOnly {
		return control.Policy{}
	}
	if p.Manual == "" {
		return control.Policy{Public: true}
	}
	if p.Version <= 0 || !control.ValidLabel(p.Manual) {
		return control.Policy{}
	}
	return control.Policy{Manual: p.Manual, ManualVersion: uint64(p.Version)}
}

type preference struct {
	DirectOnly bool   `json:"directOnly"`
	Manual     string `json:"manual"`
	Version    int64  `json:"version,omitempty"`
}

// LocalSupportPolicy only reads the route preference of the current owner's
// host directory. Do not guess a manual route after a change of installation.
func LocalSupportPolicy(dir string) control.Policy {
	if !filepath.IsAbs(dir) {
		return control.Policy{}
	}
	base := filepath.Join(dir, "mosshub-sdk")
	dirs, err := os.ReadDir(base)
	if os.IsNotExist(err) {
		return control.Policy{Public: true}
	}
	if err != nil {
		return control.Policy{}
	}
	var current preference
	seen := false
	for _, d := range dirs {
		if !d.IsDir() || !control.ValidLabel(d.Name()) {
			continue
		}
		data, e := os.ReadFile(filepath.Join(base, d.Name(), "state", "local.json"))
		if os.IsNotExist(e) {
			continue
		}
		var v struct {
			Network preference `json:"network"`
		}
		if e != nil || json.Unmarshal(data, &v) != nil || seen && v.Network != current {
			return control.Policy{}
		}
		current, seen = v.Network, true
	}
	return supportPolicy(current)
}

const supportName = "support.session"
const supportWire uint16 = 1

var errSupportProtocol = errors.New("support.protocol")

// SupportLink is a single owner of the receive stream. A replacement gets a
// fresh node and alias. Pending business operations are never replayed here.
type SupportLink struct {
	ctx                            context.Context
	cancel                         context.CancelCauseFunc
	done                           chan struct{}
	readable, writable, space      chan struct{}
	mu                             sync.Mutex
	status                         SupportUpdate
	polledOpen                     bool
	sendQ                          [3][]SupportFrame
	recvQ                          []SupportFrame
	recvBytes, sendCount, nextLane int
	pong                           chan uint64
	ack                            chan uint64
}

func (c SupportConfig) policy() control.Policy {
	if c.Network.LAN {
		return control.Policy{}
	}
	if c.Routing == nil {
		return c.Policy
	}
	p := c.Routing()
	if p.Core || (p.Manual != "" && (p.Public || !control.ValidLabel(p.Manual))) || (p.Manual != "") != (p.ManualVersion > 0) {
		return control.Policy{}
	}
	return p
}

func StartSupport(parent context.Context, c SupportConfig) (*SupportLink, error) {
	p := c.Policy
	if c.Control == nil || !control.ValidLabel(c.Room) || c.Generation == 0 || p.Core ||
		(p.Manual != "" && (p.Public || !control.ValidLabel(p.Manual))) || (p.Manual != "") != (p.ManualVersion > 0) {
		return nil, control.ErrInvalid
	}
	if err := parent.Err(); err != nil {
		return nil, err
	}
	if c.Network.LAN {
		c.Policy = control.Policy{}
	}
	ctx, cancel := context.WithCancelCause(parent)
	s := &SupportLink{ctx: ctx, cancel: cancel, done: make(chan struct{}),
		readable: make(chan struct{}, 1), writable: make(chan struct{}, 1), space: make(chan struct{}, 1),
		ack: make(chan uint64, 4), pong: make(chan uint64, 4), status: SupportUpdate{OK: true, State: "connecting"}}
	go func() {
		defer close(s.done)
		s.finish(s.start(c))
	}()
	return s, nil
}

// Validate the control projection before it enters the general peer pool.
// In particular a valid friendship, or a different room on the same two
// installations, is never sufficient for this transport.
func (c SupportConfig) matches(b control.ExternalBinding) bool {
	return b.Entry == "support" && b.Use == control.Support && b.Valid() &&
		b.RoomID == c.Room && b.Version == c.Generation && b.Provider != c.Staff
}
func (c SupportConfig) call(ctx context.Context, q control.Request) (control.Reply, error) {
	r, err := c.Control.Call(ctx, q)
	if err != nil || !r.Changed {
		return r, err
	}
	var remote control.ExternalBinding
	for _, b := range r.External {
		if b.Use != control.Support && b.Entry != "support" {
			continue
		}
		if !c.matches(b) || remote.Alias != "" {
			return control.Reply{}, control.ErrDenied
		}
		remote = b
	}
	for _, p := range r.Peers {
		if grant := p.Access[control.Support]; grant != 0 && (p.ID != "" || p.Key.Alias != remote.Alias || grant != remote.Grant) {
			return control.Reply{}, control.ErrDenied
		}
	}
	return r, nil
}
func (c SupportConfig) binding(n *node.Node) (control.ExternalBinding, bool) {
	for _, b := range n.External() {
		if c.matches(b) {
			return b, true
		}
	}
	return control.ExternalBinding{}, false
}

func (s *SupportLink) start(c SupportConfig) error {
	n, err := node.Open(s.ctx, node.Config{Control: control.ClientFunc(c.call), Listen: []control.Use{control.Support},
		Network: c.Network, LocalTCP: true, Policy: c.Policy, Routing: c.policy, DirectAllowed: c.DirectAllowed,
		Poll: 2 * time.Second, Setup: 25 * time.Second})
	if err != nil {
		return err
	}
	defer n.Close()
	// Publish the terminal status before the best-effort leave. A peer can
	// observe an accepted message immediately before EOF, so only one reader
	// publishes the terminal state and it keeps the tail for Poll.
	err = s.connect(c, n)
	if cause := n.Err(); cause != nil && !errors.Is(cause, context.Canceled) && !errors.Is(cause, net.ErrClosed) {
		err = cause
	}
	s.finish(err)
	return err
}
func (s *SupportLink) connect(c SupportConfig, n *node.Node) error {
	setup, cancel := context.WithTimeout(s.ctx, 45*time.Second)
	defer cancel()
	var conn *node.Conn
	var err error
	if c.Staff {
		conn, err = c.dial(setup, n)
	} else {
		l, e := n.Listen(node.Service{Use: control.Support, Name: supportName, Version: supportWire,
			Allow: func(p node.PeerInfo) bool {
				b, ok := c.binding(n)
				return ok && p.Direction == "in" && p.Use == control.Support && p.Alias == b.Alias && p.Grant == b.Grant
			}})
		if e != nil {
			return e
		}
		defer l.Close()
		conn, err = l.Accept(setup)
	}
	if err != nil {
		return err
	}
	defer conn.Close()
	b, ok := c.binding(n)
	if !ok || b.Alias != conn.Peer().Alias || b.Grant != conn.Peer().Grant {
		return control.ErrDenied
	}
	if err := c.confirm(conn, n.Self().ID, b); err != nil {
		return err
	}
	cancel()
	s.mu.Lock()
	if s.ctx.Err() != nil {
		s.mu.Unlock()
		return context.Cause(s.ctx)
	}
	s.status.State = "open"
	s.status.Path = conn.Path().Kind
	s.mu.Unlock()
	supportWake(s.readable)
	return s.stream(conn)
}

func (c SupportConfig) dial(ctx context.Context, n *node.Node) (*node.Conn, error) {
	tick := time.NewTicker(80 * time.Millisecond)
	defer tick.Stop()
	for {
		if b, ok := c.binding(n); ok {
			p := c.policy()
			t := node.Target{Device: b.Alias, Use: control.Support, Service: supportName, Version: supportWire,
				Routes: route.Options{DirectOnly: !p.Public && p.Manual == "", Manual: p.Manual}}
			stream, e := n.Dial(ctx, t)
			if !errors.Is(e, control.ErrUnsupported) {
				return stream, e
			}
			// Register can become visible just before Listen is installed.
			// This retry is limited to a refused service open, before any
			// business frame. Never redial a started stream here.
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-n.Done():
				return nil, n.Err()
			case <-time.After(300 * time.Millisecond):
			}
			if cur, ok := c.binding(n); !ok || cur != b {
				return nil, control.ErrConflict
			}
			return n.Dial(ctx, t)
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-n.Done():
			return nil, n.Err()
		case <-tick.C:
		}
	}
}

// Both endpoints confirm the anonymous identities assigned to this room
// inside the already authenticated MossNet stream, before exposing open.
type supportGreeting struct {
	Wire       uint16 `json:"v"`
	Room       string `json:"room"`
	Generation uint64 `json:"generation"`
	Grant      uint64 `json:"grant"`
	From       string `json:"from"`
	To         string `json:"to"`
	Staff      bool   `json:"staff"`
}

func (c SupportConfig) confirm(conn net.Conn, self string, b control.ExternalBinding) error {
	_ = conn.SetDeadline(time.Now().Add(8 * time.Second))
	defer conn.SetDeadline(time.Time{})
	mine := supportGreeting{supportWire, c.Room, c.Generation, b.Grant, self, b.PeerID, c.Staff}
	want := supportGreeting{supportWire, c.Room, c.Generation, b.Grant, b.PeerID, self, !c.Staff}
	if c.Staff {
		if err := wire.Write(conn, mine); err != nil {
			return err
		}
	}
	var got supportGreeting
	if err := wire.Read(conn, &got); err != nil {
		return err
	}
	if want != got || self == b.PeerID {
		return control.ErrDenied
	}
	if !c.Staff {
		return wire.Write(conn, mine)
	}
	return nil
}

func supportCode(err error) string {
	switch {
	case err == nil, errors.Is(err, context.Canceled):
		return ""
	case errors.Is(err, control.ErrDenied), errors.Is(err, identity.ErrMismatch), errors.Is(err, relay.ErrDenied):
		return "denied"
	case errors.Is(err, control.ErrConflict), errors.Is(err, control.ErrRetired), errors.Is(err, identity.ErrExpired):
		return "stale"
	case errors.Is(err, control.ErrInvalid):
		return "invalid"
	case errors.Is(err, control.ErrBusy), errors.Is(err, relay.ErrBusy):
		return "busy"
	case errors.Is(err, control.ErrOffline), errors.Is(err, control.ErrUnavailable):
		return "offline"
	case errors.Is(err, control.ErrUnsupported):
		return "unsupported"
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, os.ErrDeadlineExceeded):
		return "timeout"
	case errors.Is(err, errSupportProtocol), errors.Is(err, wire.ErrFrame):
		return "protocol"
	default:
		return "disconnected"
	}
}

func (s *SupportLink) finish(err error) {
	s.mu.Lock()
	if s.status.State != "closed" {
		s.status.State = "closed"
		s.status.Code = supportCode(err)
		s.sendQ = [3][]SupportFrame{}
		s.sendCount = 0
		s.status.Buffered = 0
		s.cancel(err)
	}
	s.mu.Unlock()
	supportWake(s.readable)
}
func (s *SupportLink) Done() <-chan struct{} { return s.done }
func (s *SupportLink) Close()                { s.finish(nil) }
