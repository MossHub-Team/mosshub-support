package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"time"

	"support.local/network/internal/control"
)

func init() { supportNetworkServe = supportService.serveNetwork }

// The native host only submits a control envelope. No personal membership,
// forwarding offer, business packet, arbitrary service ID or private core.
func supportRequest(raw json.RawMessage) (control.Request, error) {
	r, err := control.Decode(raw)
	if err != nil || len(r.Keep) != 0 || r.PauseCore != nil || r.PauseSequence != 0 {
		return r, control.ErrInvalid
	}
	validPolicy := func(p control.Policy) bool {
		return !p.Core && ((p.Manual == "" && p.ManualVersion == 0) || (!p.Public && supportID.MatchString(p.Manual) && p.ManualVersion > 0))
	}
	if h := r.Hello; h != nil {
		if h.LAN || h.Offer != "" || h.PublicOffer != "" || h.Standby || len(h.CarryKey) != 0 ||
			len(h.Listen) != 1 || h.Listen[0] != control.Support || !validPolicy(h.Policy) {
			return r, control.ErrDenied
		}
	}
	if b := r.Publishing; b != nil && (b.ListingID != "" || b.Policy == nil || !validPolicy(*b.Policy)) {
		return r, control.ErrDenied
	}
	if g := r.Signal; g != nil {
		if g.Use != control.Support && g.Use != control.Relay {
			return r, control.ErrDenied
		}
		switch g.Kind {
		case "offer", "answer":
			if !syncDataChannel(g.SDP, g.Kind) {
				return r, control.ErrInvalid
			}
		case "invite":
			if g.Use != control.Support || g.SDP != "" {
				return r, control.ErrInvalid
			}
		default:
			return r, control.ErrInvalid
		}
	}
	return r, nil
}

func (h supportService) serveNetwork(w http.ResponseWriter, r *http.Request, q supportCommand, p Principal, device string) {
	req, err := supportRequest(q.Network)
	var reply control.Reply
	if err == nil {
		
		trace := ""
		if !q.Staff && req.Action == "send" && req.Signal != nil && req.Signal.Use == control.Support && req.Signal.Kind == "answer" {
			trace = traceID()
		}
		start := time.Now()
		reply, err = h.supportMeet(r.Context(), q, p, device, req, trace)
		if trace != "" && err == nil {
			h.s.recordAccount(r.Context(), trace, p.UserID, "core_support_answer", start)
		}
	}
	if err != nil {
		switch {
		case errors.Is(err, control.ErrInvalid), errors.Is(err, control.ErrUnsupported):
			fail(w, 400)
		case errors.Is(err, ErrUnauthorized):
			fail(w, 401)
		case errors.Is(err, control.ErrDenied), errors.Is(err, syncDenied):
			fail(w, 403)
		case errors.Is(err, control.ErrOffline), errors.Is(err, control.ErrConflict), errors.Is(err, control.ErrRetired):
			fail(w, 409)
		case errors.Is(err, control.ErrBusy):
			fail(w, 429)
		default:
			fail(w, 503)
		}
		return
	}
	consoleJSON(w, 200, reply)
}

// The same signed protocol is used in both domains. Reserve the alias across
// them so an ordinary workspace can never appear as a support installation.
func (x *syncTxn) reserveNetworkAlias(alias string, support bool) error {
	if err := x.lockDiscovery([]string{alias}); err != nil {
		return err
	}
	table := "support_net_endpoints"
	if support {
		table = "identity_sync_net_bindings"
	}
	var used bool
	if err := x.tx.QueryRowContext(x.ctx, "SELECT EXISTS(SELECT 1 FROM "+table+" WHERE instance=$1)", alias).Scan(&used); err != nil {
		return err
	}
	if used {
		return control.ErrConflict
	}
	return nil
}

type supportEndpoint struct {
	id, session string
	grant       uint64
	watch       ecoWatch
	state       control.State
}

func (h supportService) supportMeet(ctx context.Context, q supportCommand, p Principal, device string, req control.Request, trace string) (control.Reply, error) {
	var empty control.Reply
	tx, err := h.s.db.BeginTx(ctx, nil)
	if err != nil {
		return empty, err
	}
	defer tx.Rollback()
	x := &syncTxn{ctx: ctx, tx: tx, owner: p.UserID, session: p.SessionID}
	// Lock the actual room while admitting a signal, so end, restart and a
	// simultaneous login cannot race an old offer into the next generation.
	var allowed, ready bool
	var installation string
	err = tx.QueryRowContext(ctx, `SELECT CASE WHEN $2 THEN agent=$3 ELSE customer=$3 END,
    CASE WHEN $2 THEN agent_device ELSE customer_device END,
    accepted_at IS NOT NULL AND generation=$4 AND agent_mossnet AND customer_mossnet
    FROM support_rooms WHERE id=$1 FOR NO KEY UPDATE`, q.Room, q.Staff, p.UserID, q.Generation).Scan(&allowed, &installation, &ready)
	if errors.Is(err, sql.ErrNoRows) {
		return empty, control.ErrConflict
	}
	if err != nil {
		return empty, err
	}
	if !allowed || installation != "" && installation != device && installation != q.legacyDevice {
		return empty, control.ErrDenied
	}
	if !ready || installation == "" {
		return empty, control.ErrConflict
	}
	var live bool
	err = tx.QueryRowContext(ctx, `SELECT true FROM identity_sessions s JOIN identity_users u ON u.id=s.user_id
    WHERE s.user_id=$1 AND s.token_hash=$2 AND s.client_kind='desktop' AND s.revoked_at IS NULL
      AND s.expires_at>now() AND u.access_status='active' AND u.authz_version=s.authz_version
      AND NOT EXISTS(SELECT 1 FROM identity_logout_events ev WHERE ev.issuer=s.issuer AND ev.closed_sid=s.sid)
    FOR SHARE OF s,u`, x.owner, x.session).Scan(&live)
	if errors.Is(err, sql.ErrNoRows) {
		return empty, ErrUnauthorized
	}
	if err != nil {
		return empty, err
	}
	ep, err := x.supportEndpoint(q, req, installation)
	if err != nil {
		return empty, err
	}
	now := time.Now().UTC()
	stun := os.Getenv("MOSSHUB_SUPPORT_STUN")
	if !supportStun.MatchString(stun) {
		stun = ""
	}
	scope := control.Scope{Self: ep.id, Revision: uint64(q.Generation), STUN: stun,
		Members: map[string]control.Member{ep.id: {Owner: ep.id, Session: ep.session, Allowed: []control.Use{control.Support}}}}
	before, update, lease := ep.state.Cursor, ep.state.Update, ep.state.Lease(ep.id)
	oldPolicy := ep.state.Devices[ep.id].Hello.Policy
	if req.Action == "register" && req.Hello != nil && req.Replace == nil {
		// The same authenticated installation may restart without a journal.
		// State.Apply still rejects retired aliases, stale replacements and epochs.
		if old, ok := ep.state.Devices[ep.id]; ok && req.Hello.Key.Alias != old.Hello.Key.Alias {
			req.Replace = &control.Previous{Alias: old.Hello.Key.Alias, Epoch: old.Epoch}
		}
	}
	ep.watch.live = true
	inner, send, err := ep.watch.prepare(&ep.state, ep.id, req)
	if err != nil {
		return empty, err
	}
	out, err := ep.state.Apply(scope, inner, now)
	if err != nil {
		return empty, err
	}
	if before != ep.state.Cursor || update != ep.state.Update || lease != out.Until || req.Action == "register" {
		if err = x.saveSupportEndpoint(q, ep); err != nil {
			return empty, err
		}
	}
	if req.Publishing != nil && oldPolicy != ep.state.Devices[ep.id].Hello.Policy {
		// Forget permits even when the same choice comes back between two
		// operator watches. The direct leg and its authorization stay intact.
		_, err = tx.ExecContext(ctx, `UPDATE identity_eco_rooms SET closed=true,offer=NULL,answer=NULL,operator=NULL,route_revision=NULL
            WHERE expires_at>now() AND (operator IS NOT NULL OR use_code='network.relay')
            AND (caller IN (SELECT instance FROM support_net_endpoints WHERE room_id=$1)
              OR callee IN (SELECT instance FROM support_net_endpoints WHERE room_id=$1))`, q.Room)
		if err != nil {
			return empty, err
		}
	}
	if req.Action == "close" {
		if err = x.closeEcoRoom(req.Instance, req.Close); err != nil {
			return empty, err
		}
	}
	if out.Self != nil {
		out, err = h.supportProjection(x, q, ep, out, req, send, now)
		if err != nil {
			return empty, err
		}
		if trace != "" {
			if _, err = tx.ExecContext(ctx, `UPDATE support_rooms SET answer_trace=$2 WHERE id=$1`, q.Room, trace); err != nil {
				return empty, err
			}
		}
	} else {
		out.Cursor += ep.watch.revision
	}
	if err = tx.Commit(); err != nil {
		return empty, err
	}
	return out, nil
}

func (x *syncTxn) supportEndpoint(q supportCommand, r control.Request, installation string) (*supportEndpoint, error) {
	if r.Action == "register" && r.Hello != nil {
		if err := x.reserveNetworkAlias(r.Hello.Key.Alias, true); err != nil {
			return nil, err
		}
		_, err := x.tx.ExecContext(x.ctx, `INSERT INTO support_net_endpoints AS b(room_id,staff,generation,session_id,installation,handle)
       VALUES($1,$2,$3,$4,$5,$6)
       ON CONFLICT(room_id,staff) DO UPDATE SET session_id=EXCLUDED.session_id,incarnation=EXCLUDED.incarnation
       WHERE b.session_id<>EXCLUDED.session_id AND b.generation=EXCLUDED.generation AND b.installation=EXCLUDED.installation`,
			q.Room, q.Staff, q.Generation, x.session, installation, ecoHandle(q.Room, x.owner, installation))
		if err != nil {
			return nil, err
		}
	}
	ep := new(supportEndpoint)
	var raw []byte
	err := x.tx.QueryRowContext(x.ctx, `SELECT handle,incarnation,state,grant_id,external_revision,external_view
    FROM support_net_endpoints WHERE room_id=$1 AND staff=$2 AND generation=$3 AND session_id=$4 AND installation=$5 FOR UPDATE`,
		q.Room, q.Staff, q.Generation, x.session, installation).Scan(&ep.id, &ep.session, &raw, &ep.grant, &ep.watch.revision, &ep.watch.key)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, control.ErrConflict
	}
	if err != nil {
		return nil, err
	}
	return ep, json.Unmarshal(raw, &ep.state)
}

func (x *syncTxn) saveSupportEndpoint(q supportCommand, ep *supportEndpoint) error {
	raw, err := json.Marshal(&ep.state)
	if err != nil {
		return err
	}
	if len(raw) > 64<<10 {
		return control.ErrBusy
	}
	p := ep.state.Devices[ep.id]
	h := p.Hello
	h.TCP = visiblePeer(control.Peer{Hello: h}, nil, 0, control.Route{}).TCP
	data, err := json.Marshal(h)
	if err != nil {
		return err
	}
	err = x.tx.QueryRowContext(x.ctx, `UPDATE support_net_endpoints SET
    state=$3::jsonb,instance=NULLIF($4,''),epoch=$5,hello=$6::jsonb,lease_until=to_timestamp($7),
    expires_at=now()+interval '4 minutes',
    grant_id=CASE WHEN instance IS DISTINCT FROM NULLIF($4,'') THEN nextval('identity_eco_generation') ELSE grant_id END
    WHERE room_id=$1 AND staff=$2 RETURNING grant_id`, q.Room, q.Staff, string(raw), h.Key.Alias, p.Epoch, string(data), p.Until).Scan(&ep.grant)
	var code interface{ SQLState() string }
	if errors.As(err, &code) && code.SQLState() == "23505" {
		return control.ErrConflict
	}
	return err
}
