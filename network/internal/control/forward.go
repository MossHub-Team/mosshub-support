package control

import (
	"slices"
	"sort"
	"support.local/network/internal/identity"
	"time"
)

// A forwarder receives a pair of throwaway aliases and a rendezvous id.
// No business use, team, SDK capability, owner or directory grant is exported.
type Pair struct {
	ID       string `json:"id"`
	A        string `json:"a"`
	B        string `json:"b"`
	Revision uint64 `json:"revision"`
	Before   int64  `json:"before"`
}
type permit struct {
	Pair
	Operator string
	Use      Use
	Grant    uint64
	Until    int64
}

const maxPairs = 128

// Bounded, deterministic public shortlist. A user-selected route is never a
// fallback for a missing volunteer, even on the same physical machine.
func (s *State) shortlist(v Scope, actor string) []string {
	var list []string
	a := s.Devices[actor].Hello
	if a.LAN || !a.Policy.Public {
		return list
	}
	for id, x := range s.Devices {
		if id != actor && (x.Hello.ICE || len(x.Hello.TCP) > 0) && v.route(id, x.Hello).Class == Public {
			list = append(list, x.Hello.Key.Alias)
		}
	}
	sort.Strings(list)
	return list[:min(4, len(list))]
}

func (s *State) offerTo(v Scope, a, b string, r Route, same bool) bool {
	if !v.Members[a].can(Relay) || !goodRoute(r, s.Devices[a].Hello, same) {
		return false
	}
	if r.Class != Public {
		return true
	}
	if s.linked(b, a, r) {
		return true
	}
	return slices.Contains(s.shortlist(v, a), s.Devices[b].Hello.Key.Alias)
}
func (s *State) linked(operator, other string, r Route) bool {
	via, peer := s.Devices[operator].Hello.Key.Alias, s.Devices[other].Hello.Key.Alias
	for _, p := range s.Pairs {
		if p.Operator == via && p.Revision == r.Revision && (p.A == peer || p.B == peer) {
			return true
		}
	}
	return false
}
func (s *State) permit(v Scope, g Signal, now time.Time) error {
	if len(s.Pairs) >= maxPairs {
		return ErrBusy
	}
	if _, ok := s.Pairs[g.ID]; ok {
		return ErrConflict
	}
	if s.Pairs == nil {
		s.Pairs = map[string]permit{}
	}
	c := s.lookup(g.Via)
	r := v.route(c, s.Devices[c].Hello)
	if c == "" || r.Revision == 0 {
		return ErrDenied
	}
	end := now.Add(OfferLife).Unix()
	s.Pairs[g.ID] = permit{Pair: Pair{g.ID, g.From, g.To, r.Revision, end}, Operator: g.Via, Use: g.Use, Grant: g.Grant, Until: now.Add(Presence).Unix()}
	return nil
}
func (s *State) prunePairs(v Scope, now int64) {
	if len(s.Pairs) == 0 {
		return
	}
	aliases := make(map[string]string, len(s.Devices))
	for id, m := range s.Devices {
		aliases[m.Hello.Key.Alias] = id
	}
	for k, p := range s.Pairs {
		a, b, c := aliases[p.A], aliases[p.B], aliases[p.Operator]
		r := v.route(c, s.Devices[c].Hello)
		ha, hb := s.Devices[a].Hello, s.Devices[b].Hello
		if a == "" || b == "" || c == "" || p.Until <= now || r.Revision != p.Revision || r.Revision == 0 ||
			v.permission(a, b, p.Use) != p.Grant || !v.Members[a].can(Relay) || !v.Members[b].can(Relay) ||
			!ha.Policy.Allows(r, p.Use) || !hb.Policy.Allows(r, p.Use) ||
			r.Class == Private && (v.Members[a].Owner != v.Members[c].Owner || v.Members[b].Owner != v.Members[c].Owner) {
			delete(s.Pairs, k)
			s.Cursor++
		}
	}
}

// Fold opaque active pair references into existing C watches. A renewal does
// not extend the admission deadline or let either endpoint rejoin an old id.
func (s *State) keep(v Scope, r Request, now time.Time) error {
	if len(r.Keep) == 0 {
		return nil
	}
	if len(r.Keep) > maxPairs || (r.Action != "watch" && r.Action != "resolve") {
		return ErrInvalid
	}
	for _, id := range r.Keep {
		if !identity.ValidID(id) {
			return ErrInvalid
		}
	}
	for _, id := range r.Keep {
		if p, ok := s.Pairs[id]; ok && p.Operator == s.Devices[v.Self].Hello.Key.Alias && p.Until-now.Unix() < 45 {
			p.Until = now.Add(Presence).Unix()
			s.Pairs[id] = p
			s.Update++
		}
	}
	return nil
}
