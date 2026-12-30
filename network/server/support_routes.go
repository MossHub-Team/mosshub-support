package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"support.local/network/internal/control"
)

// A support client has a single external peer. Recompute it from room,
// session and current operator privileges, not a stored list of friends.
// Only the support use and a scoped, active transport can be projected.
func (h supportService) supportProjection(x *syncTxn, q supportCommand, ep *supportEndpoint, out control.Reply, req control.Request, send bool, now time.Time) (control.Reply, error) {
	out.Cursor += ep.watch.revision
	if send && (req.Signal.Kind == "invite" || req.Signal.Use == control.Relay) {
		ids := []string{req.Instance, req.Signal.To}
		if req.Signal.Via != "" {
			ids = append(ids, req.Signal.Via)
		}
		if err := x.lockDiscovery(ids); err != nil {
			return out, err
		}
	}
	view := externalView{}
	var peer control.Peer
	var other Principal
	var raw []byte
	var handle string
	var grant uint64
	err := x.tx.QueryRowContext(x.ctx, `SELECT handle,epoch,hello,grant_id,user_id,auth_time FROM support_net_live
    WHERE room_id=$1 AND staff<>$2 AND generation=$3`, q.Room, q.Staff, q.Generation).
		Scan(&handle, &peer.Epoch, &raw, &grant, &other.UserID, &other.AuthTime)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return out, err
	}
	if err == nil && !q.Staff {
		// An administrator may be a support operator without an explicit role row.
		// Match precisely the same live authorization as the original poll.
		who, e := h.identityFrom(x.ctx, x.tx, other)
		if e != nil && !errors.Is(e, sql.ErrNoRows) {
			return out, e
		}
		if e != nil || !who.staff {
			return out, control.ErrDenied
		}
	}
	if err == nil {
		if e := json.Unmarshal(raw, &peer.Hello); e != nil {
			return out, e
		}
		grant = max(grant, ep.grant)
		p := visiblePeer(peer, []control.Use{control.Support}, grant, control.Route{})
		mine, theirs := out.Self.Policy, peer.Policy
		shared := control.Policy{}
		if mine.Manual == "" && theirs.Manual == "" {
			shared.Public = mine.Public && theirs.Public
		} else if mine.Manual != "" && mine.Manual == theirs.Manual && mine.ManualVersion == theirs.ManualVersion {
			shared.Manual, shared.ManualVersion = mine.Manual, mine.ManualVersion
		}
		p.Policy = shared
		b := control.ExternalBinding{Alias: p.Key.Alias, Entry: "support", RoomID: q.Room, Version: uint64(q.Generation),
			Provider: !q.Staff, PeerID: handle, Grant: grant, Use: control.Support}
		if !b.Valid() || !p.Offers(control.Support) {
			return out, control.ErrDenied
		}
		view.Peers = []control.Peer{p}
		view.Rights = []control.ExternalBinding{b}
		if shared.Public || shared.Manual != "" {
			if e := x.supportRoutes(q.Room, grant, &view); e != nil {
				return out, e
			}
		}
	}
	out.Peers = view.Peers
	out.External = view.Rights
	if send {
		if e := x.sendEcoSignal(out, *req.Signal, now); e != nil {
			return out, e
		}
		return ecoAck(out), nil
	}
	if len(out.Peers) > 0 {
		if e := x.externalRooms(out, &view); e != nil {
			return out, e
		}
	}
	key := ""
	if len(view.Peers) > 0 {
		data, e := json.Marshal(view)
		if e != nil {
			return out, e
		}
		key = hash(string(data))
	}
	if key != ep.watch.key {
		if _, e := x.tx.ExecContext(x.ctx, `UPDATE support_net_endpoints SET external_revision=external_revision+1,
            external_view=$3 WHERE room_id=$1 AND staff=$2`, q.Room, q.Staff, key); e != nil {
			return out, e
		}
		out.Cursor++
	}
	if req.Action == "watch" && req.After == out.Cursor {
		return ecoAck(out), nil
	}
	out.Signals = view.Signals
	out.Changed = true
	return out, nil
}

// Both ends see the same bounded shortlist. Keep an operator in use even
// when newer volunteer listings were added during an ongoing session.
func (x *syncTxn) supportRoutes(room string, grant uint64, view *externalView) error {
	rows, e := x.tx.QueryContext(x.ctx, `SELECT listing_id,revision,public_route,epoch,hello
    FROM support_net_routes v WHERE room_id=$1 AND v.grant_id=$2
    ORDER BY EXISTS(SELECT 1 FROM identity_eco_rooms r WHERE r.operator=v.operator
        AND r.route_revision=v.revision AND r.use_code='support.session' AND r.grant_id=v.grant_id AND r.expires_at>now()) DESC,
        revision DESC LIMIT 4`, room, grant)
	if e != nil {
		return e
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var revision int64
		var public bool
		var p control.Peer
		var raw []byte
		if e = rows.Scan(&id, &revision, &public, &p.Epoch, &raw); e != nil {
			return e
		}
		if e = json.Unmarshal(raw, &p.Hello); e != nil {
			return e
		}
		view.Peers = append(view.Peers, visiblePeer(p, []control.Use{control.Relay}, uint64(revision), ecoRoute(id, revision, public)))
	}
	return rows.Err()
}

// No room ID, use, account, installation ID or SDK authorization reaches
// the operator. Only an actual invitation produces two anonymous relay legs.
func (x *syncTxn) supportRelayPeers(v *externalView, aliases []string) error {
	if len(aliases) == 0 || v.Route == nil {
		return nil
	}
	rows, e := x.tx.QueryContext(x.ctx, `SELECT epoch,hello FROM support_net_live
    WHERE instance=ANY($1::text[]) ORDER BY instance`, aliases)
	if e != nil {
		return e
	}
	defer rows.Close()
	for rows.Next() {
		var p control.Peer
		var raw []byte
		if e = rows.Scan(&p.Epoch, &raw); e != nil {
			return e
		}
		if e = json.Unmarshal(raw, &p.Hello); e != nil {
			return e
		}
		v.Peers = append(v.Peers, visiblePeer(p, []control.Use{control.Relay}, v.Route.Revision, control.Route{}))
	}
	return rows.Err()
}
