package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"support.local/network/internal/control"
	mid "support.local/network/internal/identity"
)

func ecoPeer(r control.Reply, alias string) (control.Peer, bool) {
	for _, p := range r.Peers {
		if p.Key.Alias == alias {
			return p, true
		}
	}
	return control.Peer{}, false
}
func sameSignal(a, b control.Signal) bool {
	left, _ := json.Marshal(a)
	right, _ := json.Marshal(b)
	return bytes.Equal(left, right)
}

// This accepts only a signed, bounded offer, answer or relay invite. The
// outer rendezvous handler has already parsed the strict data-channel SDP.
func (x *syncTxn) sendEcoSignal(r control.Reply, g control.Signal, now time.Time) error {
	p, ok := ecoPeer(r, g.To)
	if !ok {
		return control.ErrOffline
	}
	if g.From == g.To || g.Grant == 0 || g.Grant != p.Access[g.Use] || g.RemoteEpoch != p.Epoch || g.Verify(*r.Self, now) != nil {
		return control.ErrDenied
	}
	if g.Kind == "answer" {
		if g.Via != "" || !p.ICE || !r.Self.ICE {
			return control.ErrInvalid
		}
		return x.answerEcoRoom(g)
	}
	if !p.Offers(g.Use) {
		return control.ErrDenied
	}
	var revision uint64
	switch g.Kind {
	case "offer":
		if g.Via != "" || !p.ICE || !r.Self.ICE {
			return control.ErrInvalid
		}
		if g.Use == control.Relay {
			var reserved bool
			err := x.tx.QueryRowContext(x.ctx, `SELECT EXISTS(SELECT 1 FROM identity_eco_rooms
            WHERE operator=$1 AND route_revision=$2 AND (caller=$3 OR callee=$3)
            AND NOT closed AND expires_at>now() AND admit_until>now())`, g.To, g.Grant, g.From).Scan(&reserved)
			if err != nil {
				return err
			}
			if !reserved {
				return control.ErrDenied
			}
		}
	case "invite":
		via, found := ecoPeer(r, g.Via)
		if !found || g.Via == g.From || g.Via == g.To || g.Use == control.Relay || !mid.ValidID(g.Via) ||
			via.ID != "" || via.Access[control.Relay] != via.Route.Revision || !r.Self.Policy.Allows(via.Route, g.Use) || !p.Policy.Allows(via.Route, g.Use) {
			return control.ErrDenied
		}
		revision = via.Route.Revision
		// Both endpoints must have actually selected this operator. Public
		// catalog access alone, or either party's manual choice, is not enough.
		var ready bool
		var err error
		if g.Use == control.Support {
			err = x.tx.QueryRowContext(x.ctx, `SELECT EXISTS(SELECT 1 FROM support_net_routes
               WHERE ((agent=$1 AND customer=$2) OR (customer=$1 AND agent=$2))
                 AND operator=$3 AND revision=$4 AND grant_id=$5)`, g.From, g.To, g.Via, revision, g.Grant).Scan(&ready)
		} else {
			return control.ErrDenied
		}
		if err != nil {
			return err
		}
		if !ready {
			return control.ErrDenied
		}
	default:
		return control.ErrInvalid
	}
	// Serialize fan-in at the destination, not across the entire directory.
	if _, err := x.tx.ExecContext(x.ctx, `SELECT pg_advisory_xact_lock(94129,hashtext($1))`, g.To); err != nil {
		return err
	}
	var stored []byte
	var live bool
	err := x.tx.QueryRowContext(x.ctx, `SELECT offer,NOT closed AND admit_until>now() FROM identity_eco_rooms WHERE id=$1`, g.ID).Scan(&stored, &live)
	if err == nil {
		var old control.Signal
		if live && json.Unmarshal(stored, &old) == nil && sameSignal(g, old) {
			return nil
		}
		return control.ErrConflict
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	var busy bool
	err = x.tx.QueryRowContext(x.ctx, `SELECT
        (SELECT count(*) FROM identity_eco_rooms WHERE (caller=$1 OR callee=$2) AND NOT closed AND admit_until>now())>=8
        OR ($3<>'' AND (SELECT count(*) FROM identity_eco_rooms WHERE operator=$3 AND expires_at>now())>=128)`,
		g.From, g.To, g.Via).Scan(&busy)
	if err != nil {
		return err
	}
	if busy {
		return control.ErrBusy
	}
	body, err := json.Marshal(g)
	if err != nil {
		return err
	}
	deadline := now.Add(control.OfferLife)
	result, err := x.tx.ExecContext(x.ctx, `INSERT INTO identity_eco_rooms(id,caller,callee,operator,
       route_revision,use_code,grant_id,offer,admit_until,expires_at)
       VALUES($1,$2,$3,nullif($4,''),nullif($5::bigint,0),$6,$7,$8::jsonb,$9,$10) ON CONFLICT DO NOTHING`,
		g.ID, g.From, g.To, g.Via, revision, string(g.Use), g.Grant, string(body), deadline, maxExpiry(now, g.Issued))
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err == nil && n == 0 {
		return control.ErrConflict
	}
	return err
}

// A timestamp at the future edge of the signature tolerance must never
// outlive the late-reply tombstone, even after the expiry worker runs.
func maxExpiry(now time.Time, issued int64) time.Time {
	end := now.Add(control.Presence)
	if latest := time.Unix(issued, 0).Add(control.OfferLife + 31*time.Second); latest.After(end) {
		return latest
	}
	return end
}

func (x *syncTxn) answerEcoRoom(g control.Signal) error {
	var proposal, existing []byte
	var live bool
	err := x.tx.QueryRowContext(x.ctx, `SELECT offer,answer,NOT closed AND admit_until>now()
       FROM identity_eco_rooms WHERE id=$1 AND caller=$2 AND callee=$3 AND operator IS NULL FOR UPDATE`,
		g.ID, g.To, g.From).Scan(&proposal, &existing, &live)
	if errors.Is(err, sql.ErrNoRows) {
		return control.ErrInvalid
	}
	if err != nil {
		return err
	}
	if !live {
		return control.ErrRetired
	}
	var offer control.Signal
	if err = json.Unmarshal(proposal, &offer); err != nil {
		return err
	}
	if offer.Kind != "offer" || offer.Use != g.Use || offer.Grant != g.Grant || offer.Epoch != g.RemoteEpoch ||
		offer.RemoteEpoch != g.Epoch {
		return control.ErrDenied
	}
	if len(existing) > 0 {
		var old control.Signal
		if json.Unmarshal(existing, &old) == nil && sameSignal(old, g) {
			return nil
		}
		return control.ErrConflict
	}
	data, err := json.Marshal(g)
	if err != nil {
		return err
	}
	_, err = x.tx.ExecContext(x.ctx, `UPDATE identity_eco_rooms SET answer=$2::jsonb WHERE id=$1`, g.ID, string(data))
	return err
}

// A pause is effective even if the same listing is selected again before
// the next watch. Retain short tombstones for old invitations. Leave private
// transfers and this device's independent role on the other side untouched.
func (x *syncTxn) closeEcoRoom(alias, id string) error {
	// Closing signalling after an established relay is normal. Keep only
	// the small admission record while the operator reports the active pair.
	_, err := x.tx.ExecContext(x.ctx, `UPDATE identity_eco_rooms SET closed=true,offer=NULL,answer=NULL
       WHERE id=$1 AND (caller=$2 OR callee=$2) AND NOT closed`, id, alias)
	return err
}

func (x *syncTxn) externalRooms(out control.Reply, v *externalView) error {
	me := out.Self.Key.Alias
	rows, err := x.tx.QueryContext(x.ctx, `SELECT CASE WHEN callee=$1 THEN offer ELSE answer END,coalesce(route_revision,0)
       FROM identity_eco_rooms WHERE ((callee=$1 AND answer IS NULL) OR (caller=$1 AND answer IS NOT NULL))
       AND NOT closed AND admit_until>now() ORDER BY id`, me)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var body []byte
		var rev uint64
		if err = rows.Scan(&body, &rev); err != nil {
			return err
		}
		var g control.Signal
		if err = json.Unmarshal(body, &g); err != nil {
			return err
		}
		p, ok := ecoPeer(out, g.From)
		if !ok || g.To != me || g.RemoteEpoch != out.Self.Epoch || g.Epoch != p.Epoch || g.Grant == 0 || g.Grant != p.Access[g.Use] {
			continue
		}
		if g.Kind == "invite" {
			via, found := ecoPeer(out, g.Via)
			if !found || via.Route.Revision == 0 || via.Route.Revision != rev || via.Access[control.Relay] != via.Route.Revision ||
				!out.Self.Policy.Allows(via.Route, g.Use) || !p.Policy.Allows(via.Route, g.Use) {
				continue
			}
		}
		v.Signals = append(v.Signals, g)
	}
	return rows.Err()
}
