package main

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"support.local/network/internal/control"
	mid "support.local/network/internal/identity"
)

type syncTxn struct {
	ctx            context.Context
	tx             *sql.Tx
	owner, session string
}

var syncDenied = errors.New("denied")

type ecoWatch struct {
	alias, key      string
	revision        uint64
	live, operating bool
}

func (w *ecoWatch) prepare(state *control.State, id string, r control.Request) (control.Request, bool, error) {
	self := state.Devices[id]
	if r.Action == "watch" {
		if w.live || w.key != "" || self.Hello.PublicOffer != "" || r.Publishing != nil || r.After < w.revision {
			r.After = 0
		} else {
			r.After -= w.revision
		}
	}
	if r.Action != "send" || r.Signal == nil {
		return r, false, nil
	}
	g := r.Signal
	local := func(alias string) bool {
		for _, m := range state.Devices {
			if m.Hello.Key.Alias == alias {
				return true
			}
		}
		return false
	}
	if local(g.To) && (g.Kind != "invite" || local(g.Via)) {
		return r, false, nil
	}
	if r.Replace != nil || r.Bind != nil || r.Publishing != nil || r.Hello != nil || r.Close != "" || r.PauseCore != nil ||
		r.PauseSequence != 0 || len(r.Keep) != 0 || !mid.ValidID(g.ID) || !mid.ValidID(g.To) || g.Use.Class() == "" {
		return r, false, control.ErrInvalid
	}
	r.Signal = nil
	r.Action = "resolve"
	return r, true, nil
}

type externalView struct {
	Peers   []control.Peer
	Rights  []control.ExternalBinding
	Signals []control.Signal
	Pairs   []control.Pair
	Route   *control.Route
}

func ecoAck(r control.Reply) control.Reply {
	return control.Reply{V: r.V, Cursor: r.Cursor, Until: r.Until}
}
func ecoHandle(seed, owner, device string) string {
	mac := hmac.New(sha256.New, []byte(seed))
	mac.Write([]byte(owner + "/" + device))
	return hex.EncodeToString(mac.Sum(nil)[:16])
}
func (x *syncTxn) lockDiscovery(aliases []string) error {
	if len(aliases) == 0 {
		return nil
	}
	_, err := x.tx.ExecContext(x.ctx, `SELECT pg_advisory_xact_lock(94127,n)
      FROM (SELECT DISTINCT hashtext(a) AS n FROM unnest($1::text[]) a ORDER BY n) sorted`, aliases)
	return err
}
func visiblePeer(remote control.Peer, uses []control.Use, transport uint64, route control.Route) control.Peer {
	// Positive projection. No owner, real device, private type, carry key,
	// operator policy, other published services or same-owner LAN endpoints.
	p := control.Peer{Hello: control.Hello{Key: remote.Key, ICE: remote.ICE}, Epoch: remote.Epoch, Access: map[control.Use]uint64{}, Route: route}
	for _, ep := range remote.TCP {
		a := ep.Addr()
		if a.IsGlobalUnicast() && !a.IsPrivate() && a.Zone() == "" {
			p.TCP = append(p.TCP, ep)
		}
	}
	for _, u := range uses {
		p.Access[u] = transport
		if remote.Offers(u) && (u != control.Relay || route.Revision != 0) {
			p.Listen = append(p.Listen, u)
		}
	}
	if route.Revision != 0 {
		p.Offer = route.Service
	}
	return p
}
func ecoRoute(id string, generation int64, public bool) control.Route {
	cls := control.Manual
	if public {
		cls = control.Public
	}
	return control.Route{Class: cls, Service: id, Revision: uint64(generation)}
}
func (s *Service) accountPrincipal(w http.ResponseWriter, r *http.Request, write bool) (Principal, bool) {
	if write && r.Header.Get("Origin") != s.cfg.PublicOrigin {
		fail(w, 403)
		return Principal{}, false
	}
	if r.Header.Get("Authorization") != "" {
		fail(w, 401)
		return Principal{}, false
	}
	p, e := s.Authenticate(r)
	if errors.Is(e, ErrSessionUnavailable) {
		fail(w, 503)
		return Principal{}, false
	}
	if e != nil || p.SessionID == "" || p.APIKeyID != "" {
		fail(w, 401)
		return Principal{}, false
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	return p, true
}
func uuid() string {
	b := make([]byte, 16)
	if _, e := rand.Read(b); e != nil {
		panic(e)
	}
	b[6] = (b[6] & 15) | 64
	b[8] = (b[8] & 63) | 128
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
}
func hash(v string) string { h := sha256.Sum256([]byte(v)); return hex.EncodeToString(h[:]) }
func fail(w http.ResponseWriter, code int) {
	w.Header().Set("Cache-Control", "no-store")
	http.Error(w, "身份验证未完成，请重试或使用邮箱登录。", code)
}
func consoleJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
func random() string {
	b := make([]byte, 32)
	if _, e := rand.Read(b); e != nil {
		panic(e)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}
