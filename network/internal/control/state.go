package control

import (
	"bytes"
	"encoding/json"
	"regexp"
	"slices"
	"support.local/network/internal/sessiondesc"
	"time"

	"support.local/network/internal/identity"
)

var short = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$")

func ValidLabel(s string) bool { return short.MatchString(s) }

type presence struct {
	PublishSequence uint64 `json:",omitempty"`
	Hello           Hello
	Session         string
	Epoch           uint64
	Until           int64
	BindSequence    uint64 `json:",omitempty"`
	PauseSequence   uint64 `json:",omitempty"`
}
type room struct {
	Offer  Signal
	Answer *Signal `json:",omitempty"`
	Until  int64
	Closed bool `json:",omitempty"`
}

// State may be stored as one small transaction per account. Its host must
// serialize updates. No authorization decisions are taken from this state.
type State struct {
	// Update tracks private writes that do not change anyone's visible directory.
	Update   uint64 `json:",omitempty"`
	Revision uint64
	Cursor   uint64
	Devices  map[string]presence
	Rooms    map[string]room
	Retired  map[string]int64
	Pairs    map[string]permit `json:",omitempty"`
}

func (s *State) remove(id string, t int64) {
	p, ok := s.Devices[id]
	if !ok {
		return
	}
	delete(s.Devices, id)
	for k, permit := range s.Pairs {
		if permit.A == p.Hello.Key.Alias || permit.B == p.Hello.Key.Alias || permit.Operator == p.Hello.Key.Alias {
			delete(s.Pairs, k)
		}
	}
	s.Retired[p.Hello.Key.Alias] = t + 180
	for k, r := range s.Rooms {
		if r.Offer.Via == p.Hello.Key.Alias || r.Offer.To == p.Hello.Key.Alias || r.Offer.From == p.Hello.Key.Alias {
			delete(s.Rooms, k)
		}
	}
	s.Cursor++
}
func (s *State) prune(view Scope, t int64) {
	if s.Devices == nil {
		s.Devices = make(map[string]presence)
	}
	if s.Rooms == nil {
		s.Rooms = make(map[string]room)
	}
	if s.Retired == nil {
		s.Retired = make(map[string]int64)
	}
	if view.Revision != s.Revision {
		s.Revision = view.Revision
		s.Cursor++
	}
	for id, p := range s.Devices {
		m, ok := view.Members[id]
		if !ok || p.Session != m.Session || m.Owner == "" || p.Until <= t {
			s.remove(id, t)
		}
	}
	for id, v := range s.Retired {
		if v <= t {
			delete(s.Retired, id)
		}
	}
	for id, r := range s.Rooms {
		if r.Until <= t {
			delete(s.Rooms, id)
			s.Cursor++
		}
	}
}
func (s *State) lookup(alias string) string {
	for k, p := range s.Devices {
		if p.Hello.Key.Alias == alias {
			return k
		}
	}
	return ""
}
func same(a, b any) bool { x, _ := json.Marshal(a); y, _ := json.Marshal(b); return bytes.Equal(x, y) }
func validate(h Hello, m Member, now time.Time) error {
	if _, e := h.Key.Parse(now); e != nil {
		return ErrInvalid
	}
	if h.PublicOffer != "" && (!ValidLabel(h.PublicOffer) || !m.can(Relay) || !slices.Contains(h.Listen, Relay)) {
		return ErrInvalid
	}
	if len(h.CarryKey) != 0 {
		return ErrInvalid
	}
	if len(h.Listen) > 16 || len(h.TCP) > 4 || h.LAN && (h.Policy != (Policy{}) || h.Offer != "") {
		return ErrInvalid
	}
	if h.Policy.Manual != "" && !short.MatchString(h.Policy.Manual) {
		return ErrInvalid
	}
	if h.Standby && h.Offer != Private {
		return ErrInvalid
	}
	if h.Offer != "" && (!short.MatchString(h.Offer) || !m.can(Relay)) {
		return ErrDenied
	}
	for i, u := range h.Listen {
		if u.Class() == "" || !m.can(u) || slices.Contains(h.Listen[:i], u) || u == Relay && h.Offer == "" && h.PublicOffer == "" {
			return ErrDenied
		}
	}
	for i, ep := range h.TCP {
		if slices.Contains(h.TCP[:i], ep) {
			return ErrInvalid
		}
		a := ep.Addr()
		if !a.IsValid() || a.Zone() != "" || a.IsUnspecified() || a.IsMulticast() || a.IsLinkLocalUnicast() || a.Is4In6() || ep.Port() < 1024 || h.LAN && !a.IsPrivate() && !a.IsLoopback() {
			return ErrInvalid
		}
	}
	return nil
}
func (s *State) register(v Scope, r Request, now time.Time) error {
	if r.Hello == nil || r.Instance != "" || r.Epoch != 0 || r.After != 0 {
		return ErrInvalid
	}
	h := *r.Hello
	if err := validate(h, v.Members[v.Self], now); err != nil {
		return err
	}
	if _, retired := s.Retired[h.Key.Alias]; retired {
		return ErrConflict
	}
	if other := s.lookup(h.Key.Alias); other != "" && other != v.Self {
		return ErrDenied
	}
	// A local host may be ready to relay for its own account. The
	// selection and epoch still come exclusively from the control scope.
	if h.Offer != "" && h.Offer != Private && v.route(v.Self, h).Class == "" {
		return ErrDenied
	}
	if old, ok := s.Devices[v.Self]; ok {
		if old.Hello.Key.Same(h.Key) && same(old.Hello, h) {
			return nil
		}
		// Compare the exact previous instance under the account lock. A delayed
		// retry from an older process cannot displace a newer listener.
		if r.Replace == nil || r.Replace.Epoch != old.Epoch || r.Replace.Alias != old.Hello.Key.Alias || h.Key.Alias == old.Hello.Key.Alias {
			return ErrConflict
		}
		if len(s.Retired) >= 256 {
			return ErrBusy
		}
		s.remove(v.Self, now.Unix())
	}
	if len(s.Devices) >= 64 || len(s.Retired) > 256 {
		return ErrBusy
	}
	s.Cursor++
	s.Devices[v.Self] = presence{Hello: h, Session: v.Members[v.Self].Session, Epoch: s.Cursor, Until: now.Unix() + int64(Presence.Seconds())}
	return nil
}
func (s *State) edge(v Scope, a, b string) Peer {
	x, y := s.Devices[a], s.Devices[b]
	access := map[Use]uint64{}
	p := Peer{Hello: y.Hello, Epoch: y.Epoch, Access: access}
	sameOwner := v.Members[a].Owner == v.Members[b].Owner
	if sameOwner {
		p.ID = b
		p.Platform = v.Members[b].Platform
	}
	p.Route = v.route(b, y.Hello)
	if a == b {
		if v.Cores[v.Members[b].Owner] == b {
			p.Selected = v.CoreEpoch
		}
		return p
	}
	for _, u := range v.Members[b].Allowed {
		if rev := v.permission(a, b, u); rev != 0 {
			access[u] = rev
		}
	}
	// Network operators are visible only for the selected scope. They do not
	// receive an account's business device list merely by volunteering.
	if s.offerTo(v, a, b, p.Route, sameOwner) {
		access[Relay] = p.Route.Revision
	} else {
		p.Route = Route{}
	}
	if r := v.route(a, x.Hello); goodRoute(r, y.Hello, sameOwner) && v.Members[b].can(Relay) &&
		(r.Class == Private || s.linked(a, b, r)) {
		access[Relay] = r.Revision
	}
	if len(access) == 0 {
		return Peer{}
	}
	if !sameOwner {
		p.CarryKey = nil
		p.PublicOffer = ""
		p.Listen = nil
		for _, u := range y.Hello.Listen {
			if access[u] != 0 {
				p.Listen = append(p.Listen, u)
			}
		}
		if len(access) == 1 && access[Relay] != 0 {
			p.Policy = Policy{}
		}
	}
	if access[Relay] == 0 || p.Route.Class == "" {
		p.Route = Route{}
		p.Offer = ""
		if slices.Contains(p.Listen, Relay) {
			visible := make([]Use, 0, len(p.Listen))
			for _, u := range p.Listen {
				if u != Relay {
					visible = append(visible, u)
				}
			}
			p.Listen = visible
		}
	}
	return p
}
func goodRoute(r Route, h Hello, same bool) bool {
	if h.LAN || r.Revision == 0 {
		return false
	}
	switch r.Class {
	case Private:
		return same && h.Policy.Core
	case Public:
		return h.Policy.Public
	case Manual:
		return h.Policy.Manual == r.Service
	}
	return false
}
func (s *State) send(v Scope, g Signal, now time.Time) error {
	if !identity.ValidID(g.ID) || g.Use.Class() == "" || g.From != s.Devices[v.Self].Hello.Key.Alias {
		return ErrInvalid
	}
	b := s.lookup(g.To)
	if b == "" || b == v.Self {
		return ErrOffline
	}
	p := s.edge(v, v.Self, b)
	if p.Epoch != g.RemoteEpoch || p.Access[g.Use] == 0 || p.Access[g.Use] != g.Grant {
		return ErrDenied
	}
	if g.Verify(s.edge(v, v.Self, v.Self), now) != nil {
		return ErrDenied
	}
	old, exists := s.Rooms[g.ID]
	if exists && old.Closed {
		if g.Kind == "answer" && g.To == old.Offer.From && g.From == old.Offer.To {
			return ErrRetired
		}
		return ErrConflict
	}
	if g.Kind == "answer" {
		if !exists || old.Offer.Kind != "offer" || old.Offer.To != g.From || old.Offer.From != g.To || old.Offer.Use != g.Use || old.Offer.Grant != g.Grant || g.Via != "" || !sessiondesc.Valid(g.SDP, g.Kind) {
			return ErrInvalid
		}
		if old.Answer != nil {
			if same(old.Answer, g) {
				return nil
			}
			return ErrConflict
		}
		old.Answer = &g
		s.Rooms[g.ID] = old
		s.Cursor++
		return nil
	}
	if !p.Offers(g.Use) {
		return ErrDenied
	}
	switch g.Kind {
	case "offer":
		if g.Via != "" || !sessiondesc.Valid(g.SDP, g.Kind) || !p.ICE || !s.Devices[v.Self].Hello.ICE {
			return ErrInvalid
		}
	case "invite":
		c := s.lookup(g.Via)
		if g.SDP != "" || g.Use == Relay || !identity.ValidID(g.Via) || c == b || c == v.Self {
			return ErrInvalid
		}
		// A previously advertised relay can change its key between a folded
		// presence watch and this invite. No reservation was made.
		if c == "" {
			return ErrOffline
		}
		r := v.route(c, s.Devices[c].Hello)
		if !p.Policy.Allows(r, g.Use) || !s.Devices[v.Self].Hello.Policy.Allows(r, g.Use) || s.edge(v, b, c).Access[Relay] == 0 || s.edge(v, v.Self, c).Access[Relay] == 0 {
			return ErrDenied
		}
	default:
		return ErrInvalid
	}
	if exists {
		if same(old.Offer, g) {
			return nil
		}
		return ErrConflict
	}
	n := 0
	for _, r := range s.Rooms {
		if !r.Closed && (r.Offer.From == g.From || r.Offer.To == g.To) {
			n++
		}
	}
	if n >= 8 || len(s.Rooms) >= 128 {
		return ErrBusy
	}
	if g.Kind == "invite" {
		if err := s.permit(v, g, now); err != nil {
			return err
		}
	}
	s.Rooms[g.ID] = room{Offer: g, Until: now.Add(OfferLife).Unix()}
	s.Cursor++
	return nil
}

// A room can outlive a friendship, a published service or an operator by
// several seconds. Retire both the offer and answer together before rendering
// a changed directory. Keep the tombstone for the original short deadline.
func (r *room) retire() {
	r.Closed = true
	r.Offer.SDP = ""
	r.Offer.Signature = nil
	r.Answer = nil
}
func (s *State) reconcileRooms(v Scope) {
	if len(s.Rooms) == 0 {
		return
	}
	for id, r := range s.Rooms {
		if r.Closed {
			continue
		}
		g := r.Offer
		a, b := s.lookup(g.From), s.lookup(g.To)
		live := a != "" && b != "" && g.Grant != 0 && s.Devices[a].Epoch == g.Epoch && s.Devices[b].Epoch == g.RemoteEpoch
		if live {
			if g.Use == Relay {
				live = s.edge(v, a, b).Access[Relay] == g.Grant && s.edge(v, b, a).Access[Relay] == g.Grant
			} else {
				live = v.permission(a, b, g.Use) == g.Grant
			}
		}
		if live && g.Kind == "invite" {
			p, ok := s.Pairs[id]
			live = ok && p.Operator == g.Via && p.A == g.From && p.B == g.To && p.Grant == g.Grant && p.Use == g.Use
		}
		if !live {
			r.retire()
			s.Rooms[id] = r
			s.Cursor++
		}
	}
}

func (s *State) Apply(v Scope, r Request, now time.Time) (Reply, error) {
	var out Reply
	if r.V != Version {
		return out, ErrUnsupported
	}
	m := v.Members[v.Self]
	if m.Owner == "" || m.Session == "" || v.Self == "" {
		return out, ErrDenied
	}
	nowsec := now.Unix()
	s.prune(v, nowsec)
	if (r.Signal != nil) != (r.Action == "send") || (r.Hello != nil) != (r.Action == "register") || (r.Close != "") != (r.Action == "close") {
		return out, ErrInvalid
	}
	if (r.Publishing != nil || r.PauseSequence != 0 || r.PauseCore != nil || r.Bind != nil) && r.Action != "watch" && r.Action != "resolve" {
		return out, ErrInvalid
	}
	if r.Replace != nil && (r.Action != "register" || !identity.ValidID(r.Replace.Alias) || r.Replace.Epoch == 0) {
		return out, ErrInvalid
	}
	if r.Action == "register" {
		if err := s.register(v, r, now); err != nil {
			return out, err
		}
	}
	self, ok := s.Devices[v.Self]
	if !ok || r.Action != "register" && (r.Epoch != self.Epoch || r.Instance != self.Hello.Key.Alias) {
		return out, ErrConflict
	}
	if r.PauseSequence != 0 && (r.PauseCore == nil || self.Hello.Offer != Private || r.PauseSequence == self.PauseSequence && *r.PauseCore != self.Hello.Standby) {
		return out, ErrInvalid
	}
	if b := r.Publishing; b != nil {
		if b.Policy != nil && (b.Policy.Manual != "" && !ValidLabel(b.Policy.Manual) || self.Hello.LAN && *b.Policy != (Policy{}) || b.Sequence == self.PublishSequence && *b.Policy != self.Hello.Policy) {
			return out, ErrInvalid
		}
		if b.Sequence == 0 || b.Sequence == self.PublishSequence && b.ListingID != self.Hello.PublicOffer || b.ListingID != "" && (!ValidLabel(b.ListingID) || !m.can(Relay) || !slices.Contains(self.Hello.Listen, Relay)) {
			return out, ErrInvalid
		}
	}
	var next Hello
	if b := r.Bind; b != nil {
		if b.Sequence == 0 || b.Sequence == self.BindSequence && !slices.Equal(b.TCP, self.Hello.TCP) {
			return out, ErrInvalid
		}
		if b.Sequence > self.BindSequence {
			next = self.Hello
			next.TCP = slices.Clone(b.TCP)
			if err := validate(next, m, now); err != nil {
				return out, err
			}
		}
	}
	s.prunePairs(v, nowsec)
	if err := s.keep(v, r, now); err != nil {
		return out, err
	}
	out.V = Version
	if b := r.Bind; b != nil && b.Sequence > self.BindSequence {
		if !slices.Equal(next.TCP, self.Hello.TCP) {
			s.Cursor++
		}
		self.Hello = next
		self.BindSequence = b.Sequence
		s.Update++
		s.Devices[v.Self] = self
	}
	if b := r.Publishing; b != nil && b.Sequence > self.PublishSequence {
		if b.Policy != nil && *b.Policy != self.Hello.Policy {
			self.Hello.Policy = *b.Policy
			s.Cursor++
		}
		if self.Hello.PublicOffer != b.ListingID {
			s.Cursor++
		}
		self.Hello.PublicOffer = b.ListingID
		self.PublishSequence = b.Sequence
		s.Devices[v.Self] = self
		s.Update++
	}
	// Zero remains the unsequenced compatibility form until the first
	// numbered update. A delayed request can still renew the device lease,
	// but cannot roll back which network it is willing to serve on.
	if r.PauseCore != nil && self.Hello.Offer == Private && r.PauseSequence >= self.PauseSequence {
		if r.PauseSequence > self.PauseSequence {
			self.PauseSequence = r.PauseSequence
			s.Devices[v.Self] = self
			s.Update++
		}
		if self.Hello.Standby != *r.PauseCore {
			self.Hello.Standby = *r.PauseCore
			s.Devices[v.Self] = self
			s.prunePairs(v, nowsec)
			s.Cursor++
		}
	}
	s.reconcileRooms(v)
	switch r.Action {
	case "register", "watch", "resolve":
	case "leave":
		s.remove(v.Self, nowsec)
		return out, nil
	case "send":
		if err := s.send(v, *r.Signal, now); err != nil {
			return out, err
		}
	case "close":
		if !identity.ValidID(r.Close) {
			return out, ErrInvalid
		}
		if room, found := s.Rooms[r.Close]; found && !room.Closed {
			if room.Offer.From != r.Instance && room.Offer.To != r.Instance {
				return out, ErrDenied
			}
			room.retire()
			s.Rooms[r.Close] = room
			s.Cursor++
		}
	default:
		return out, ErrInvalid
	}
	if self.Until-nowsec < 45 {
		leaf, err := self.Hello.Key.Parse(now)
		if err != nil {
			return Reply{}, ErrDenied
		}
		self.Until = min(now.Add(Presence).Unix(), leaf.NotAfter.Unix())
		s.Devices[v.Self] = self
	}
	out.Cursor = s.Cursor
	out.Until = self.Until
	if r.Action == "send" || r.Action == "close" || r.Action == "watch" && r.After == s.Cursor {
		return out, nil
	}
	mine := s.edge(v, v.Self, v.Self)
	out.Self = &mine
	if mine.Route.Revision > 0 {
		for _, p := range s.Pairs {
			if p.Operator == mine.Key.Alias && p.Revision == mine.Route.Revision {
				out.Pairs = append(out.Pairs, p.Pair)
			}
		}
	}
	out.Changed = true
	if !self.Hello.LAN {
		out.STUN = v.STUN
	}
	for id := range s.Devices {
		if id != v.Self {
			p := s.edge(v, v.Self, id)
			if p.Epoch != 0 {
				out.Peers = append(out.Peers, p)
			}
		}
	}
	for _, room := range s.Rooms {
		if room.Closed {
			continue
		}
		if room.Offer.To == mine.Key.Alias && room.Answer == nil {
			out.Signals = append(out.Signals, room.Offer)
		}
		if room.Answer != nil && room.Answer.To == mine.Key.Alias {
			out.Signals = append(out.Signals, *room.Answer)
		}
	}
	return out, nil
}
