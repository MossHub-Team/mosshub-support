// Package node exposes authenticated, cancellable point-to-point connections.
// Dial success means the requested peer accepted the protocol, never that a
// business operation ran. Recovery of committed work belongs to the host.
package node

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"support.local/network/internal/control"
	"support.local/network/internal/identity"
	"support.local/network/internal/relay"
	"support.local/network/internal/release"
	"support.local/network/internal/route"
	"support.local/network/internal/transport"
)

const Version = release.Library

var ErrUnsupported = control.ErrUnsupported
var ErrDenied = control.ErrDenied
var ErrClosed = net.ErrClosed

type Config struct {
	Routing      func() control.Policy
	ResolveRelay func(context.Context) error
	CarryKey     []byte
	Previous     *control.Previous // only a host with the device-local process lock may supply this
	// DirectAllowed can restrict candidate attempts to host-approved routes.
	// It never grants service access or changes either party's relay policy.
	DirectAllowed func(control.Peer, control.Use) bool
	// PausePrivate is a local veto, read without I/O. It can only narrow
	// the account-selected core role, never create a new role.
	PausePrivate                  func() bool
	Control                       control.Client
	Credential                    *identity.Credential
	Listen                        []control.Use
	Policy                        control.Policy
	Network                       transport.Network
	LocalTCP                      bool     // refresh private interface listeners when the network changes
	TCP                           []string // explicit bind addresses, never obtained from an application command
	Poll, Setup, RelayDelay, Idle time.Duration
}
type Target struct {
	Device  string
	Use     control.Use
	Service string
	Version uint16
	Routes  route.Options
}
type Service struct {
	Use     control.Use
	Name    string
	Version uint16
	Allow   func(PeerInfo) bool
	Handle  func(context.Context, *Conn)
}
type PeerInfo struct {
	ID, Alias, Direction, Service, Platform string
	Use                                     control.Use
	Epoch, Grant                            uint64
	Version                                 uint16
}
type PathInfo struct {
	Flow           uint64
	Handshake      time.Duration
	Attempt        string
	Epoch, Network uint64
	Kind           string
	Legs           [2]transport.Leg
	Connected      time.Time
	Setup          time.Duration
}
type Failure struct {
	Layer, Stage, Reason, RetryClass, PathKind, Leg string
	Epoch                                           uint64
	At                                              time.Time
	cause                                           error
}

func (e *Failure) Error() string { return e.Layer + "." + e.Stage + "." + e.Reason }
func (e *Failure) Unwrap() error { return e.cause }
func category(e error) (string, string) {
	switch {
	case e == nil:
		return "ok", "none"
	case errors.Is(e, context.Canceled):
		return "cancelled", "none"
	case errors.Is(e, context.DeadlineExceeded), errors.Is(e, os.ErrDeadlineExceeded):
		return "timeout", "recheck"
	case errors.Is(e, identity.ErrMismatch):
		return "identity_mismatch", "stop"
	case errors.Is(e, identity.ErrExpired):
		return "identity_expired", "refresh"
	case errors.Is(e, control.ErrDenied):
		return "denied", "stop"
	case errors.Is(e, control.ErrRetired):
		return "retired", "stop"
	case errors.Is(e, control.ErrUnavailable):
		return "control_unavailable", "recheck"
	case errors.Is(e, control.ErrOffline):
		return "offline", "wait"
	case errors.Is(e, control.ErrConflict):
		return "stale", "refresh"
	case errors.Is(e, control.ErrInvalid):
		return "invalid", "stop"
	case errors.Is(e, control.ErrUnsupported):
		return "unsupported", "stop"
	case errors.Is(e, control.ErrBusy), errors.Is(e, relay.ErrBusy):
		return "busy", "wait"
	case errors.Is(e, relay.ErrQuota):
		return "quota", "alternate"
	case errors.Is(e, relay.ErrDenied):
		return "relay_denied", "alternate"
	case errors.Is(e, relay.ErrExpired):
		return "join_expired", "alternate"
	case errors.Is(e, relay.ErrStorage):
		return "ledger", "alternate"
	case errors.Is(e, relay.ErrPair):
		return "pair_mismatch", "stop"
	case errors.Is(e, relay.ErrStopped):
		return "stopped", "wait"
	case errors.Is(e, transport.ErrPath):
		return "path", "alternate"
	case errors.Is(e, transport.ErrBadCandidate):
		return "candidate", "stop"
	case errors.Is(e, route.ErrNoRelay):
		return "no_common_relay", "wait"
	case errors.Is(e, transport.ErrNoPair):
		return "no_pair", "alternate"
	case errors.Is(e, net.ErrClosed), errors.Is(e, io.EOF):
		return "closed", "recheck"
	case errors.Is(e, io.ErrUnexpectedEOF):
		return "truncated", "recheck"
	}
	return "connection", "recheck"
}

type Event struct {
	Sequence, Network                    uint64
	Leg, RetryClass                      string
	At                                   time.Time
	Stage, Outcome, Reason, Kind, Source string
	Flow, Epoch                          uint64
	Legs                                 [2]transport.Leg
	In, Out, Pending                     int64
	Elapsed                              time.Duration
	Gap                                  bool
}
type Stats struct {
	Cursor, Control, Folded, ControlFailures uint64
	LegIn, LegOut                            int64
	LatestIssue                              Issue
	Build                                    string
	Protocol                                 int
	CoreEpoch                                uint64
	Opened, Closed, Failed, LostEvents       uint64
	In, Out                                  int64
	Active, Links, Waiting, Bridges          int
	Network                                  uint64
}

func (n *Node) Stats() Stats {
	n.mu.Lock()
	v := n.stats
	v.Build, v.Protocol = release.Internal, release.Wire
	v.In, v.Out = n.usage.read.Load(), n.usage.written.Load()
	v.LegIn, v.LegOut = n.usage.legRead.Load(), n.usage.legWritten.Load()
	v.Active = len(n.conns)
	v.Links = len(n.links)
	n.mu.Unlock()
	return v
}
func (n *Node) Watch(ctx context.Context) <-chan Event {
	ch := make(chan Event, 32)
	n.mu.Lock()
	if n.ctx.Err() != nil {
		close(ch)
	} else {
		n.watchers[ch] = false
		n.startLocked(func() {
			select {
			case <-n.ctx.Done():
			case <-ctx.Done():
			}
			n.mu.Lock()
			delete(n.watchers, ch)
			close(ch)
			n.mu.Unlock()
		})
	}
	n.mu.Unlock()
	return ch
}
func (n *Node) emit(ev Event) {
	ev.At = time.Now()
	n.mu.Lock()
	defer n.mu.Unlock()
	n.pushLocked(&ev)
	for c, lost := range n.watchers {
		ev.Gap = lost
		select {
		case c <- ev:
			n.watchers[c] = false
		default:
			n.stats.LostEvents++
			select {
			case <-c:
			default:
			}
			ev.Gap = true
			select {
			case c <- ev:
				n.watchers[c] = false
			default:
				n.watchers[c] = true
			}
		}
	}
}
func (n *Node) failure(stage, kind string, epoch uint64, err error) error {
	why, cl := category(err)
	leg, sub, via := locate(err)
	if sub != "" {
		stage = sub
	}
	if via != "" {
		kind = via
	}
	n.mu.Lock()
	n.stats.Failed++
	n.mu.Unlock()
	n.emit(Event{Stage: stage, Flow: epoch, Epoch: epoch, Leg: leg, RetryClass: cl, Outcome: "failed", Reason: why, Kind: kind})
	return &Failure{Layer: "network", Stage: stage, Reason: why, RetryClass: cl, Leg: leg, PathKind: kind, Epoch: epoch, At: time.Now(), cause: err}
}

type Listener struct {
	n       *Node
	service Service
	queue   chan *Conn
	closed  chan struct{}
	once    sync.Once
}

func (l *Listener) Accept(ctx context.Context) (*Conn, error) {
	if l.service.Handle != nil {
		return nil, ErrUnsupported
	}
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-l.closed:
			return nil, ErrClosed
		case <-l.n.ctx.Done():
			return nil, ErrClosed
		case c := <-l.queue:
			if c.ctx.Err() == nil {
				return c, nil
			}
		}
	}
}
func (l *Listener) Close() error {
	l.once.Do(func() {
		close(l.closed)
		n := l.n
		n.mu.Lock()
		delete(n.listeners, serviceKey{l.service.Use, l.service.Name, l.service.Version})
		var retired []*Conn
		for c := range n.conns {
			if c.listener == l {
				retired = append(retired, c)
			}
		}
		n.mu.Unlock()
		for _, c := range retired {
			c.close("service")
		}
	})
	return nil
}
func (n *Node) Listen(s Service) (*Listener, error) {
	if s.Use != control.Support || s.Name != "support.session" || s.Version == 0 || s.Use == control.Relay || s.Allow == nil {
		return nil, ErrDenied
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.draining || n.ctx.Err() != nil {
		return nil, ErrClosed
	}
	if !n.self.Offers(s.Use) {
		return nil, ErrUnsupported
	}
	k := serviceKey{s.Use, s.Name, s.Version}
	if n.listeners[k] != nil {
		return nil, control.ErrConflict
	}
	l := &Listener{n: n, service: s, closed: make(chan struct{}), queue: make(chan *Conn, 16)}
	n.listeners[k] = l
	return l, nil
}

type Conn struct {
	net.Conn
	n                  *Node
	peer               PeerInfo
	path               PathInfo
	listener           *Listener
	via                string
	ctx                context.Context
	cancel             context.CancelFunc
	stop               sync.Once
	in, out, last      atomic.Int64
	upload, download   goodput
	endedBy            atomic.Pointer[string]
	checking           atomic.Bool
	lastCheck, writing atomic.Int64
}

func (c *Conn) Peer() PeerInfo           { return c.peer }
func (c *Conn) Path() PathInfo           { return c.path }
func (c *Conn) Context() context.Context { return c.ctx }
func (c *Conn) LastProgress() time.Time  { return time.Unix(0, c.last.Load()) }
func (c *Conn) Read(p []byte) (int, error) {
	n, e := c.Conn.Read(p)
	if n > 0 {
		c.in.Add(int64(n))
		c.account(int64(n), 0)
		now := time.Now()
		c.last.Store(now.UnixNano())
		c.sampleRate(n, true, now)
	}
	return n, e
}
func (c *Conn) Write(p []byte) (int, error) {
	c.writing.Add(1)
	n, e := c.Conn.Write(p)
	c.writing.Add(-1)
	if n > 0 {
		c.out.Add(int64(n))
		c.account(0, int64(n))
		now := time.Now()
		c.last.Store(now.UnixNano())
		c.sampleRate(n, false, now)
	}
	return n, e
}
func (c *Conn) CloseWrite() error {
	if v, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return v.CloseWrite()
	}
	return ErrUnsupported
}
func (c *Conn) Close() error { return c.close("caller") }
func (c *Conn) close(by string) error {
	var err error
	c.stop.Do(func() {
		c.endedBy.Store(&by)
		c.cancel()
		if by != "caller" {
			_ = c.Conn.SetDeadline(time.Now())
		}
		err = c.Conn.Close()
		n := c.n
		n.mu.Lock()
		delete(n.conns, c)
		n.stats.Closed++
		n.mu.Unlock()
		n.emit(Event{Stage: "stream", Outcome: "closed", Flow: c.path.Flow, Network: c.path.Network, Source: by, Kind: c.path.Kind, Epoch: c.path.Epoch, Legs: c.path.Legs, In: c.in.Load(), Out: c.out.Load(), Elapsed: time.Since(c.path.Connected)})
	})
	return err
}
