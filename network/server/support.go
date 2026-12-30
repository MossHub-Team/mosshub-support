package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"
)

// Only unanswered invitations expire. The 45-second heartbeat is transport
// liveness, never an indication that either participant ended support.
const staleRoom = `(accepted_at IS NULL AND expires_at<=now())`
const awayAfter = `interval '45 seconds'`
const discardOfflineSDP = `UPDATE support_rooms
 SET generation=generation+1,offer='',answer='',answer_trace=''
 WHERE accepted_at IS NOT NULL AND (offer<>'' OR answer<>'')
 AND least(customer_seen,agent_seen)<now()-` + awayAfter

var supportID = regexp.MustCompile("^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$")
var supportAddress = regexp.MustCompile("^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$")
var supportStun = regexp.MustCompile("^stuns?:[a-zA-Z0-9.-]+(:[0-9]{1,5})?$")

// Set by the MossNet build only. The legacy binary and its rollback need no
// dependency on either a workspace registration or the new presence tables.
var supportNetworkServe func(supportService, http.ResponseWriter, *http.Request, supportCommand, Principal, string)

type supportCommand struct {
	SupportVersion int             `json:"supportVersion,omitempty"`
	Network        json.RawMessage `json:"network,omitempty"`
	legacyDevice   string          // Only for a connection established before the device binding upgrade.
	Action         string          `json:"action"`
	User           string          `json:"user"`
	Device         string          `json:"device"`
	Staff          bool            `json:"staff"`
	Room           string          `json:"room"`
	Email          string          `json:"email"`
	Generation     int             `json:"generation"`
	SDP            string          `json:"sdp"`
}

type supportResponse struct {
	SupportVersion int             `json:"supportVersion,omitempty"`
	MossNet        bool            `json:"mossnet,omitempty"`
	PeerAway       bool            `json:"peerAway,omitempty"`
	State          string          `json:"state"`
	Room           string          `json:"room,omitempty"`
	Name           string          `json:"name,omitempty"`
	Generation     int             `json:"generation,omitempty"`
	SDP            string          `json:"sdp,omitempty"`
	Stun           string          `json:"stun,omitempty"`
	Rows           []supportLogRow `json:"rows,omitempty"`
	Diagnostic     string          `json:"diagnostic,omitempty"`
}

func (h supportService) serve(w http.ResponseWriter, r *http.Request) {
	p, ok := h.s.accountPrincipal(w, r, true)
	if !ok {
		return
	}
	ctx := r.Context()
	var q supportCommand
	if !supportDecode(w, r, &q) || q.SupportVersion < 0 || q.SupportVersion > 1 ||
		(len(q.Network) > 0) != (q.Action == "network") || q.User != p.UserID || !supportID.MatchString(q.Device) || (q.Room != "" && !supportID.MatchString(q.Room)) {
		fail(w, 400)
		return
	}
	var desktop bool
	if err := h.s.db.QueryRowContext(ctx, "SELECT client_kind='desktop' FROM identity_sessions WHERE token_hash=$1", p.SessionID).Scan(&desktop); err != nil || !desktop || p.AndroidDeviceBound {
		fail(w, 403)
		return
	}
	var who supportIdentity
	if q.Staff || q.Action == "accept" {
		var err error
		who, err = h.identity(ctx, p)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			fail(w, 503)
			return
		}
		if err != nil || q.Staff && !who.staff {
			fail(w, 403)
			return
		}
	}
	// A fresh authenticated desktop session on the same installation may rejoin.
	// Neither account identity alone nor knowledge of a room ID proves device possession.
	device := hash("desktop-support-v2:" + p.UserID + ":" + q.Device)
	q.legacyDevice = hash(p.SessionID + ":" + q.Device)
	if q.Action == "network" {
		if supportNetworkServe == nil || q.SupportVersion != 1 || q.Room == "" || q.Generation < 1 || q.SDP != "" || q.Email != "" {
			fail(w, 400)
			return
		}
		supportNetworkServe(h, w, r, q, p, device)
		return
	}
	trace := traceID()
	started := time.Now()
	out, status, err := h.process(ctx, q, who, device, trace)
	if err != nil {
		fail(w, 503)
		return
	}
	// Once both peers are connected they only need authorization and the
	// current generation. A changed generation still needs a full negotiation.
	if q.Action == "poll" && q.Room == out.Room && out.State == "accepted" &&
		q.Generation == out.Generation && r.Header.Get("X-MossHub-Connected") == "1" {
		out.SDP, out.Stun = "", ""
	}
	if supportNetworkServe != nil && q.SupportVersion == 1 {
		out.SupportVersion = 1
	}
	if status == 200 && (q.Action == "accept" || q.Action == "answer") {
		h.s.recordAccount(ctx, trace, p.UserID, "core_support_"+q.Action, started)
	}
	supportJSON(w, r, status, out)
}

func supportJSON(w http.ResponseWriter, r *http.Request, status int, out supportResponse) {
	// Only the native client opts in. Small heartbeats stay uncompressed.
	if status == http.StatusOK && (len(out.SDP) > 0 || len(out.Rows) > 0) &&
		strings.EqualFold(strings.TrimSpace(r.Header.Get("Accept-Encoding")), "gzip") {
		if raw, err := json.Marshal(out); err == nil && len(raw) >= 512 {
			var buf bytes.Buffer
			writer, _ := gzip.NewWriterLevel(&buf, gzip.BestSpeed)
			_, writeErr := writer.Write(raw)
			if writer.Close() == nil && writeErr == nil && buf.Len()+32 < len(raw) {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Content-Encoding", "gzip")
				w.Header().Add("Vary", "Accept-Encoding")
				w.WriteHeader(status)
				_, _ = w.Write(buf.Bytes())
				return
			}
		}
	}
	consoleJSON(w, status, out)
}

func (h supportService) process(ctx context.Context, q supportCommand, who supportIdentity, device, trace string) (supportResponse, int, error) {
	db := h.s.db
	idle := supportResponse{State: "idle"}
	conflict := supportResponse{State: "closed"}
	invalid := supportResponse{State: "invalid"}
	if q.Action == "poll" && !q.Staff {
		_, err := db.ExecContext(ctx, `INSERT INTO support_presence(user_id) VALUES($1)
  ON CONFLICT(user_id) DO UPDATE SET seen_at=now() WHERE support_presence.seen_at<now()-interval '6 seconds'`, q.User)
		if err != nil {
			return idle, 503, err
		}
	}
	switch q.Action {
	case "invite":
		if !q.Staff {
			return invalid, 403, nil
		}
		email := strings.ToLower(strings.TrimSpace(q.Email))
		if q.Room != "" || len(email) > 254 || !supportAddress.MatchString(email) {
			return invalid, 400, nil
		}
		res, err := db.ExecContext(ctx, `INSERT INTO support_presence(user_id,seen_at,next_invite)
     VALUES($1,now()-interval '1 minute',now()+interval '5 seconds')
     ON CONFLICT(user_id) DO UPDATE SET next_invite=now()+interval '5 seconds'
     WHERE support_presence.next_invite IS NULL OR support_presence.next_invite<=now()`, q.User)
		if err != nil {
			return idle, 503, err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return idle, 429, nil
		}
		customer, err := h.lookup(ctx, email)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return idle, 503, err
		}
		if customer == "" || customer == q.User {
			return idle, 409, nil
		}
		_, err = db.ExecContext(ctx, `DELETE FROM support_rooms WHERE (customer=$1 OR agent=$2) AND `+staleRoom, customer, q.User)
		if err != nil {
			return idle, 503, err
		}
		res, err = db.ExecContext(ctx, `INSERT INTO support_rooms(id,customer,agent,agent_device,agent_name,email_check)
  SELECT $1,$2,$3,$4,$5,$6 WHERE EXISTS(
   SELECT 1 FROM support_presence WHERE user_id=$2 AND seen_at>now()-interval '30 seconds')
  ON CONFLICT DO NOTHING`, uuid(), customer, q.User, device, who.name, hash(email))
		if err != nil {
			return idle, 503, err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return idle, 409, nil
		}
	case "poll":
	case "accept", "end", "offer", "answer", "restart", "logs":
		if q.Room == "" {
			return invalid, 400, nil
		}
	default:
		return invalid, 400, nil
	}
	// Only a still-pending invitation is visible to more than one customer device.
	scope := "customer=$1 AND (customer_device='' OR customer_device IN ($2,$4))"
	if q.Staff {
		scope = "agent=$1 AND agent_device IN ($2,$4)"
	}
	scope += " AND ($3='' OR id=NULLIF($3,'')::uuid) AND NOT " + staleRoom
	args := []any{q.User, device, q.Room, q.legacyDevice}
	installationScope := scope
	readScope := scope
	readArgs := args
	var change string
	switch q.Action {
	case "poll":
		if !q.Staff && q.Room == "" {
			// Idle devices see pending invites only. Do not prolong a finished local session.
			readScope += " AND accepted_at IS NULL"
		}
	case "end":
		res, err := db.ExecContext(ctx, "DELETE FROM support_rooms WHERE "+scope, args...)
		if err != nil {
			return idle, 503, err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return conflict, 409, nil
		}
		return conflict, 200, nil
	case "accept":
		if q.Staff {
			return invalid, 403, nil
		}
		if q.Generation > 0 {
			// The customer explicitly re-enabled this room's tools after an app restart.
			// Never treat this as acceptance of another/pending invitation.
			change = "accept_trace=$6"
			scope += " AND accepted_at IS NOT NULL AND generation=$5"
			args = append(args, q.Generation, trace)
			break
		}
		change = `customer_device=$2,accepted_at=now(),customer_seen=now(),accept_trace=$5,
   expires_at='infinity'::timestamptz,email_check=''`
		scope += " AND accepted_at IS NULL AND email_check=$6"
		args = append(args, trace, hash(who.email))
	case "offer", "answer", "restart":
		if q.Generation < 1 {
			return invalid, 400, nil
		}
		scope += " AND accepted_at IS NOT NULL AND generation=$5"
		args = append(args, q.Generation)
		if q.Action == "restart" {
			change = "generation=generation+1,offer='',answer='',answer_trace=''"
		} else {
			if supportNetworkServe != nil {
				scope += " AND NOT (agent_mossnet AND customer_mossnet)"
			}
			if q.Staff != (q.Action == "offer") || !strings.HasPrefix(q.SDP, "v=0") || !strings.Contains(q.SDP, "m=application ") ||
				strings.Contains(q.SDP, "m=video ") || strings.Contains(q.SDP, "m=audio ") || len(q.SDP) > 32768 {
				return invalid, 400, nil
			}
			args = append(args, q.SDP)
			if q.Staff {
				change = "offer=$6"
				scope += " AND offer=''"
			} else {
				change = "answer=$6,answer_trace=$7"
				scope += " AND offer<>'' AND answer=''"
				args = append(args, trace)
			}
		}
	case "logs":
		if !q.Staff {
			return invalid, 403, nil
		}
		return h.logs(ctx, scope, args, q.User)
	}
	if change != "" {
		res, err := db.ExecContext(ctx, "UPDATE support_rooms SET "+change+" WHERE "+scope, args...)
		if err != nil {
			return idle, 503, err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			if q.Action != "restart" {
				return conflict, 409, nil
			}
			// Both peers can detect one outage. Reuse the winning restart and its SDP.
			readScope += " AND accepted_at IS NOT NULL AND generation>$5"
			readArgs = args
		}
	}
	var out supportResponse
	var accepted bool
	sdp, heartbeat, peerSeen := "offer", "customer_seen", "agent_seen"
	if q.Staff {
		sdp, heartbeat, peerSeen = "answer", "agent_seen", "customer_seen"
	}
	// Only the accepting customer's native host receives the per-room diagnostic trace.
	var diagnostic string
	var agentNet, customerNet bool
	flags := "false,false"
	if supportNetworkServe != nil {
		flags = "agent_mossnet,customer_mossnet"
	}
	err := db.QueryRowContext(ctx, `SELECT id,agent_name,accepted_at IS NOT NULL,generation,diagnostic_trace,`+sdp+`,accepted_at IS NOT NULL AND `+peerSeen+`<now()-`+awayAfter+
		","+flags+" FROM support_rooms WHERE "+readScope, readArgs...).Scan(&out.Room, &out.Name, &accepted, &out.Generation, &diagnostic, &out.SDP, &out.PeerAway, &agentNet, &customerNet)
	if errors.Is(err, sql.ErrNoRows) {
		if q.Action == "restart" {
			return conflict, 409, nil
		}
		if q.Room != "" {
			return conflict, 200, nil
		}
		return idle, 200, nil
	}
	if err != nil {
		return idle, 503, err
	}
	// Capabilities belong to the installation which accepted/invited, never
	// to another computer that observed a pending invitation. The flags only
	// advance. The row lock also serializes simultaneous upgrades and offers.
	ready := agentNet && customerNet
	if supportNetworkServe != nil && q.SupportVersion == 1 && (accepted || q.Staff) &&
		((q.Staff && !agentNet) || (!q.Staff && !customerNet)) &&
		(q.Action == "poll" || q.Action == "invite" || q.Action == "accept" || q.Action == "restart") {
		mine, other := "customer_mossnet", "agent_mossnet"
		if q.Staff {
			mine, other = other, mine
		}
		err = db.QueryRowContext(ctx, "UPDATE support_rooms SET "+mine+"=true,"+
			"generation=generation+CASE WHEN "+other+" AND (offer<>'' OR answer<>'') THEN 1 ELSE 0 END,"+
			"offer=CASE WHEN "+other+" THEN '' ELSE offer END,answer=CASE WHEN "+other+" THEN '' ELSE answer END,"+
			"answer_trace=CASE WHEN "+other+" AND NOT "+mine+" THEN '' ELSE answer_trace END WHERE "+installationScope+
			" RETURNING generation,agent_mossnet AND customer_mossnet", q.User, device, out.Room, q.legacyDevice).Scan(&out.Generation, &ready)
		if errors.Is(err, sql.ErrNoRows) {
			return conflict, 409, nil
		}
		if err != nil {
			return idle, 503, err
		}
	}
	out.State = "invited"
	if accepted {
		out.State = "accepted"
		out.MossNet = ready
		if out.PeerAway || ready {
			out.SDP = ""
		}
		if !q.Staff {
			out.Diagnostic = diagnostic
		}
		if stun := os.Getenv("MOSSHUB_SUPPORT_STUN"); supportStun.MatchString(stun) && !ready {
			out.Stun = stun
		}
	}
	if accepted || q.Staff {
		if _, err = db.ExecContext(ctx, "UPDATE support_rooms SET "+heartbeat+"=now() WHERE id=$1 AND "+heartbeat+"<now()-interval '5 seconds'", out.Room); err != nil {
			return idle, 503, err
		}
	}
	return out, 200, nil
}

type supportLogRow struct {
	Title  string `json:"title"`
	Result string `json:"result"`
	MS     int64  `json:"ms"`
}

func (h supportService) logs(ctx context.Context, scope string, args []any, operator string) (supportResponse, int, error) {
	out := supportResponse{State: "accepted", Rows: []supportLogRow{}}
	var customer, accepted, answered, diagnostic string
	where := scope + " AND accepted_at IS NOT NULL"
	err := h.s.db.QueryRowContext(ctx, "SELECT customer,accept_trace,answer_trace,diagnostic_trace FROM support_rooms WHERE "+where, args...).Scan(&customer, &accepted, &answered, &diagnostic)
	if errors.Is(err, sql.ErrNoRows) {
		return supportResponse{State: "closed"}, 403, nil
	}
	if err != nil {
		return out, 503, err
	}
	// Only server-generated traces from this room. The client cannot provide a query or a trace.
	for _, step := range []struct{ trace, code, label string }{{accepted, "core_support_accept", "接受支持"}, {answered, "core_support_answer", "连接协商"}} {
		if step.trace == "" {
			continue
		}
		raw, status, err := h.search(ctx, map[string]any{"src": "accounts", "actor": customer, "trace": step.trace, "hours": 3, "operator": operator})
		if err != nil || status != 200 {
			return supportResponse{State: "unavailable"}, 503, nil
		}
		var page struct {
			Events []struct {
				Source, Actor, Trace, Operation, Result string
				MS                                      int64 `json:"duration_ms"`
			} `json:"events"`
		}
		if json.Unmarshal(raw, &page) != nil {
			return supportResponse{State: "unavailable"}, 503, nil
		}
		for _, e := range page.Events {
			if e.Source != "accounts" || e.Actor != customer || e.Trace != step.trace || (e.Operation != "" && e.Operation != step.code) {
				continue
			}
			switch e.Result {
			case "ok", "failed", "rejected", "timeout", "cancelled":
				out.Rows = append(out.Rows, supportLogRow{step.label, e.Result, e.MS})
			}
			break
		}
	}
	// Diagnostic labels come from the release catalogue. Never forward a raw row.
	raw, status, err := h.search(ctx, map[string]any{"src": "client", "client": "windows", "trace": diagnostic, "hours": 3, "operator": operator})
	if err != nil || status != 200 {
		return supportResponse{State: "unavailable"}, 503, nil
	}
	var desktop struct {
		Events []struct {
			Source, Client, Trace, Area, Result, Reason string
			Title                                       string `json:"operation_label"`
			MS                                          int64  `json:"duration_ms"`
		} `json:"events"`
	}
	if json.Unmarshal(raw, &desktop) != nil {
		return supportResponse{State: "unavailable"}, 503, nil
	}
	for _, e := range desktop.Events {
		if e.Source != "client" || e.Client != "windows" || e.Trace != diagnostic || e.Title == "" {
			continue
		}
		switch e.Area {
		case "deployment", "app", "storage", "download", "update", "ui":
		default:
			continue
		}
		switch e.Result {
		case "failed", "timeout", "rejected", "recovered":
		default:
			continue
		}
		name := e.Title
		if why := supportReasons[e.Reason]; why != "" {
			name += " · " + why
		}
		out.Rows = append(out.Rows, supportLogRow{name, e.Result, e.MS})
		if len(out.Rows) >= 22 {
			break
		}
	}
	var active bool
	err = h.s.db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM support_rooms WHERE "+where+")", args...).Scan(&active)
	if err != nil || !active {
		return supportResponse{State: "closed"}, 403, err
	}
	return out, 200, nil
}

var supportReasons = map[string]string{"offline": "网络离线", "dns": "域名解析", "timeout": "超时", "tls": "安全连接", "permission": "权限不足", "storage": "存储空间", "unavailable": "服务不可用", "interrupted": "传输中断", "rate_limit": "请求过于频繁", "invalid": "校验失败", "unsupported": "暂不支持", "crash": "应用异常"}
