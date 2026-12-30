package main

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"
)

// Query by a server-generated trace from an active room only.
func (s *Service) searchLogs(ctx context.Context, q map[string]any) ([]byte, int, error) {
	rows, e := s.db.QueryContext(ctx, "select body from support_events where trace=$1 and created_at>now()-interval '3 hours' order by created_at desc limit 22", q["trace"])
	if e != nil {
		return nil, 503, e
	}
	defer rows.Close()
	events := []json.RawMessage{}
	for rows.Next() {
		var b []byte
		if e = rows.Scan(&b); e != nil {
			return nil, 503, e
		}
		events = append(events, b)
	}
	if e = rows.Err(); e != nil {
		return nil, 503, e
	}
	raw, e := json.Marshal(map[string]any{"events": events})
	return raw, 200, e
}
func (s *Service) record(ctx context.Context, trace string, event map[string]any) {
	event["trace"] = trace
	b, e := json.Marshal(event)
	if e != nil {
		return
	}
	s.db.ExecContext(ctx, "insert into support_events(trace,body) values($1,$2)", trace, string(b))
}
func traceID() string { return strings.ReplaceAll(uuid(), "-", "") }
func (s *Service) recordAccount(ctx context.Context, trace, uid, op string, start time.Time) {
	s.record(ctx, trace, map[string]any{"source": "accounts", "actor": uid, "operation": op, "result": "ok", "duration_ms": time.Since(start).Milliseconds()})
}
func (s *Service) event(w http.ResponseWriter, r *http.Request) {
	p, ok := s.accountPrincipal(w, r, true)
	if !ok {
		return
	}
	var v struct{ Trace, Action string }
	if !supportDecode(w, r, &v) || len(v.Trace) != 32 {
		fail(w, 400)
		return
	}
	result := "failed"
	switch v.Action {
	case "support_ice_timeout":
		result = "timeout"
	case "support_ice_restored":
		result = "recovered"
	case "support_ice_lost", "support_ice_failed", "support_ice_signal":
	default:
		fail(w, 400)
		return
	}
	var allowed bool
	e := s.db.QueryRowContext(r.Context(), "select exists(select 1 from support_rooms where customer=$1 and diagnostic_trace=$2 and accepted_at is not null)", p.UserID, v.Trace).Scan(&allowed)
	if e != nil || !allowed {
		fail(w, 403)
		return
	}
	s.record(r.Context(), v.Trace, map[string]any{"source": "client", "client": "windows", "area": "app", "operation_label": "支持连接", "result": result})
	w.WriteHeader(204)
}
