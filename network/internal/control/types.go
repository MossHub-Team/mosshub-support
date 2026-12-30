// Package control describes the small messages exchanged via an authenticated
// host. It has no file, chat, model, payment or generic forwarding endpoint.
package control

import (
	"context"
	"encoding/json"
	"errors"
	"net/netip"
	"time"

	"support.local/network/internal/identity"
	"support.local/network/internal/release"
	"support.local/network/internal/wire"
)

const Version = release.Wire
const MaxRequest = 24 * 1024
const MaxSDP = 16 * 1024
const Presence = 75 * time.Second
const OfferLife = 28 * time.Second

var (
	ErrInvalid     = errors.New("control.invalid")
	ErrDenied      = errors.New("control.denied")
	ErrRetired     = errors.New("control.attempt_retired")
	ErrOffline     = errors.New("control.offline")
	ErrUnavailable = errors.New("control.unavailable")
	ErrConflict    = errors.New("control.stale")
	ErrBusy        = errors.New("control.busy")
	ErrUnsupported = errors.New("control.unsupported")
)

type Use string

const (
	Relay   Use = "network.relay"
	Support Use = "support.session"
)

func (u Use) Class() string {
	switch u {
	case Relay:
		return "network"
	case Support:
		return "support"
	}
	return ""
}

const (
	Private = "core"
	Public  = "public"
	Manual  = "manual"
)

// Policy is a limit, not a grant. An empty policy allows direct traffic only.
type Policy struct {
	Core          bool   `json:"core,omitempty"`
	Public        bool   `json:"public,omitempty"`
	Manual        string `json:"manual,omitempty"`
	ManualVersion uint64 `json:"manualVersion,omitempty"`
}
type Route struct {
	Class    string `json:"class"`
	Service  string `json:"service"`
	Revision uint64 `json:"revision"`
}

func (p Policy) Allows(r Route, u Use) bool {
	if r.Service == "" || r.Revision == 0 || u.Class() == "" || u == Relay {
		return false
	}
	switch r.Class {
	case Private:
		return p.Core && u.Class() == "self"
	case Public:
		return p.Public
	case Manual:
		return p.Manual == r.Service
	}
	return false
}

type Hello struct {
	PublicOffer string `json:"publicOffer,omitempty"`
	CarryKey    []byte `json:"carryKey,omitempty"` // public box key, visible only to the same account
	// A local OS restriction can remove an elected bridge without
	// revoking the signed device, its other uses, or its ownership.
	Standby bool             `json:"standby,omitempty"`
	Key     identity.Public  `json:"key"`
	Listen  []Use            `json:"listen,omitempty"`
	Policy  Policy           `json:"policy"`
	Offer   string           `json:"offer,omitempty"` // service selected by its operator
	TCP     []netip.AddrPort `json:"tcp,omitempty"`
	ICE     bool             `json:"ice,omitempty"`
	LAN     bool             `json:"lan,omitempty"`
}
type Peer struct {
	PublicRoute *Route `json:"publicRoute,omitempty"`
	Selected    uint64 `json:"selectedCoreEpoch,omitempty"` // only on this installation's own registration
	Hello
	Platform string         `json:"platform,omitempty"`
	ID       string         `json:"id,omitempty"` // only exposed for devices of the same account
	Epoch    uint64         `json:"epoch"`
	Access   map[Use]uint64 `json:"access,omitempty"`
	Route    Route          `json:"route,omitempty"`
}

func (p Peer) Ref() string {
	if p.ID != "" {
		return p.ID
	}
	return p.Key.Alias
}
func (p Peer) Offers(u Use) bool {
	for _, v := range p.Listen {
		if v == u {
			return true
		}
	}
	return false
}

type Signal struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"`
	From        string `json:"from"`
	To          string `json:"to"`
	Use         Use    `json:"use"`
	Epoch       uint64 `json:"epoch"`
	RemoteEpoch uint64 `json:"remoteEpoch"`
	Grant       uint64 `json:"grant"`
	Via         string `json:"via,omitempty"`
	SDP         string `json:"sdp,omitempty"`
	Issued      int64  `json:"issued"`
	Signature   []byte `json:"signature,omitempty"`
}

func (s Signal) signing() []byte {
	s.Signature = nil
	b, _ := json.Marshal(s)
	return append([]byte("mossnet/signal/1\n"), b...)
}
func (s *Signal) Sign(k *identity.Credential) error {
	if k.Public.Alias != s.From {
		return ErrDenied
	}
	b, err := k.Sign(s.signing())
	s.Signature = b
	return err
}
func (s Signal) Verify(p Peer, now time.Time) error {
	if p.Key.Alias != s.From || p.Epoch != s.Epoch || s.Issued > now.Unix()+30 || s.Issued < now.Add(-OfferLife-30*time.Second).Unix() {
		return ErrDenied
	}
	return p.Key.Verify(s.signing(), s.Signature, now)
}

// Bindings updates only this live installation's transport addresses. A delayed
// signed poll from an older network cannot restore an obsolete candidate.
type Bindings struct {
	Sequence uint64           `json:"sequence"`
	TCP      []netip.AddrPort `json:"tcp"`
}

// Previous identifies only the last transport generation of the same device.
// It confers no authority. The host authenticates every register independently.
type Previous struct {
	Alias string `json:"alias"`
	Epoch uint64 `json:"epoch"`
}
type Publishing struct {
	Policy    *Policy `json:"policy,omitempty"`
	ListingID string  `json:"listingId"`
	Sequence  uint64  `json:"sequence"`
}

type Request struct {
	Publishing *Publishing `json:"publishing,omitempty"`
	Replace    *Previous   `json:"replace,omitempty"`
	Bind       *Bindings   `json:"bind,omitempty"`
	Keep       []string    `json:"keep,omitempty"`
	PauseCore  *bool       `json:"pauseCore,omitempty"`
	// Sequenced within one registration. Presence and on-change refreshes
	// can reach the host out of order.
	PauseSequence uint64  `json:"pauseSeq,omitempty"`
	V             int     `json:"v"`
	Action        string  `json:"action"`
	Instance      string  `json:"instance,omitempty"`
	Epoch         uint64  `json:"epoch,omitempty"`
	After         uint64  `json:"after,omitempty"`
	Hello         *Hello  `json:"hello,omitempty"`
	Signal        *Signal `json:"signal,omitempty"`
	Close         string  `json:"close,omitempty"`
}

// ExternalBinding is issued by the authenticated directory. Access is for
// the transport pair. Grant identifies one relationship, public version or accepted room.
// A listing can be withdrawn without interrupting unrelated users of the link.
type ExternalBinding struct {
	Alias          string `json:"alias"`
	Entry          string `json:"entry"`
	PeerID         string `json:"peerId"`
	RoomID         string `json:"roomId,omitempty"`
	RelationshipID string `json:"relationshipId,omitempty"`
	ListingID      string `json:"listingId,omitempty"`
	Version        uint64 `json:"version,omitempty"`
	ServiceID      string `json:"serviceId,omitempty"`
	Grant          uint64 `json:"grant"`
	Use            Use    `json:"use"`
	Provider       bool   `json:"provider,omitempty"`
}

type Reply struct {
	External []ExternalBinding `json:"external,omitempty"`
	V        int               `json:"v"`
	Cursor   uint64            `json:"cursor"`
	Until    int64             `json:"until"`
	Changed  bool              `json:"changed,omitempty"`
	Self     *Peer             `json:"self,omitempty"`
	Peers    []Peer            `json:"peers,omitempty"`
	Pairs    []Pair            `json:"pairs,omitempty"`
	Signals  []Signal          `json:"signals,omitempty"`
	STUN     string            `json:"stun,omitempty"`
}
type Client interface {
	Call(context.Context, Request) (Reply, error)
}
type ClientFunc func(context.Context, Request) (Reply, error)

func (f ClientFunc) Call(c context.Context, r Request) (Reply, error) { return f(c, r) }

func Decode(data []byte) (req Request, err error) {
	if wire.Decode(data, &req, MaxRequest) != nil || req.V != Version {
		return Request{}, ErrInvalid
	}
	return req, nil
}

// Scope is built by the host from *verified* account state for each call.
// Never deserialize it from a node request. A member is scoped to one valid
// installation/session. Grants are external inputs from separate product APIs.
type Scope struct {
	Self     string
	Members  map[string]Member
	Grants   []Grant
	Cores    map[string]string
	Routes   map[string]Eligibility // operator device -> verified service
	Revision uint64
	// Optional, independent watermarks for host membership and core role.
	// Reassigning a relay must not end unrelated direct conversations.
	SelfRevision, CoreEpoch uint64
	STUN                    string
}
type Member struct {
	Owner, Session, Platform string
	Allowed                  []Use
}
type Grant struct {
	A, B     string
	Use      Use
	Revision uint64
}
type Eligibility struct {
	Route
	Approved, Listed, Volunteered, Free, Available bool
}

func (s Scope) permission(a, b string, u Use) uint64 {
	x, y := s.Members[a], s.Members[b]
	if a == b || x.Owner == "" || y.Owner == "" || !x.can(u) || !y.can(u) {
		return 0
	}
	switch u.Class() {
	case "self":
		if x.Owner == y.Owner {
			if s.SelfRevision != 0 {
				return s.SelfRevision
			}
			return max(1, s.Revision)
		}
	case "support":
		for _, g := range s.Grants {
			if g.Use == u && g.Revision != 0 && ((g.A == a && g.B == b) || (g.B == a && g.A == b)) {
				return g.Revision
			}
		}
	}
	return 0
}
func (m Member) can(u Use) bool {
	for _, v := range m.Allowed {
		if v == u {
			return true
		}
	}
	return false
}
func (s Scope) route(a string, h Hello) Route {
	m := s.Members[a]
	if h.Offer == "" || !m.can(Relay) || h.LAN || h.Standby {
		return Route{}
	}
	if h.Offer == Private && s.Cores[m.Owner] == a {
		epoch := s.CoreEpoch
		if epoch == 0 {
			epoch = max(s.Revision, 1)
		}
		return Route{Private, Private, epoch}
	}
	e := s.Routes[a]
	if h.Offer == Private || !e.Available || e.Service != h.Offer || e.Revision == 0 {
		return Route{}
	}
	if (e.Class == Public && e.Approved && e.Listed && e.Volunteered && e.Free) || e.Class == Manual {
		return e.Route
	}
	return Route{}
}
