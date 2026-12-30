package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"

	"strconv"

	"time"
)

const supportAdminPath = "/auth-bff/v1/admin/support"
const supportPath = "/v1/me/support"

type supportService struct {
	s      *Service
	main   *sql.DB
	search func(context.Context, map[string]any) ([]byte, int, error)
}

func (s *Service) RegisterSupport(ctx context.Context, mux *http.ServeMux, main *sql.DB) {
	h := supportService{s, main, s.searchLogs}
	mux.HandleFunc("POST "+supportPath, h.serve)
	go func() {
		tick := time.NewTicker(time.Minute)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				s.db.ExecContext(ctx, "DELETE FROM support_events WHERE created_at<now()-interval '3 hours'")
				s.db.ExecContext(ctx, "DELETE FROM support_rooms WHERE "+staleRoom)
				s.db.ExecContext(ctx, discardOfflineSDP)
				s.db.ExecContext(ctx, "DELETE FROM support_presence WHERE seen_at<now()-interval '5 minutes'")
			}
		}
	}()
}

func supportDecode(w http.ResponseWriter, r *http.Request, v any) bool {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 48<<10))
	d.DisallowUnknownFields()
	return r.URL.RawQuery == "" && d.Decode(v) == nil && d.Decode(&struct{}{}) == io.EOF
}

type supportIdentity struct {
	name, email  string
	staff, admin bool
}

func (h supportService) identity(ctx context.Context, p Principal) (supportIdentity, error) {
	return h.identityFrom(ctx, h.s.db, p)
}

// A transport poll already owns a Core transaction. Reuse that connection
// when checking the remote operator instead of nesting a second pool lease.
func (h supportService) identityFrom(ctx context.Context, db interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}, p Principal) (supportIdentity, error) {
	var a supportIdentity
	var legacy string
	err := db.QueryRowContext(ctx, `SELECT min(legacy_user_id),EXISTS(SELECT 1 FROM support_agents WHERE user_id=$1)
 FROM identity_legacy_links WHERE module_id='main' AND user_id=$1 HAVING count(*)=1`, p.UserID).Scan(&legacy, &a.staff)
	if err != nil {
		return a, err
	}
	id, err := strconv.ParseInt(legacy, 10, 64)
	if err != nil {
		return a, sql.ErrNoRows
	}
	err = h.main.QueryRowContext(ctx, `SELECT username,email_norm,role='admin' FROM identity_users
 WHERE id=$1 AND active AND (email_verified OR email_verification_exempt) AND credentials_changed_at<=$2`, id, p.AuthTime).Scan(&a.name, &a.email, &a.admin)
	a.staff = a.staff || a.admin
	return a, err
}

func (h supportService) lookup(ctx context.Context, email string) (string, error) {
	var id int64
	err := h.main.QueryRowContext(ctx, `SELECT min(id) FROM identity_users WHERE email_norm=$1
 AND active AND (email_verified OR email_verification_exempt) HAVING count(*)=1`, email).Scan(&id)
	if err != nil {
		return "", err
	}
	return h.owner(ctx, id)
}
func (h supportService) owner(ctx context.Context, id int64) (string, error) {
	var uid string
	err := h.s.db.QueryRowContext(ctx, `SELECT l.user_id FROM identity_legacy_links l JOIN identity_users u ON u.id=l.user_id
 WHERE l.module_id='main' AND l.legacy_user_id=$1 AND u.access_status='active'`, strconv.FormatInt(id, 10)).Scan(&uid)
	return uid, err
}

// The desktop updater can request only this immutable package. The staff
