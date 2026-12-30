package main

import (
	"context"
	"database/sql"
	"errors"
	"github.com/coreos/go-oidc/v3/oidc"
	_ "github.com/jackc/pgx/v5/stdlib"
	"log"
	"net/http"
	"os"
	"strings"
	"time"
)

type Service struct {
	db             *sql.DB
	cfg            struct{ PublicOrigin string }
	nativePassword *nativePasswordProvider
}
type Principal struct {
	UserID, SessionID, APIKeyID string
	AuthTime                    time.Time
	AndroidDeviceBound          bool
}

var ErrUnauthorized = errors.New("unauthorized")
var ErrSessionUnavailable = errors.New("unavailable")

func (s *Service) Authenticate(r *http.Request) (Principal, error) {
	var p Principal
	c, e := r.Cookie("support_session")
	if e != nil || c.Value == "" {
		return p, ErrUnauthorized
	}
	e = s.db.QueryRowContext(r.Context(), `SELECT u.id,s.token_hash,s.auth_time FROM identity_sessions s JOIN identity_users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.client_kind='desktop' AND s.revoked_at IS NULL AND s.expires_at>now() AND u.access_status='active' AND s.authz_version=u.authz_version AND NOT EXISTS(SELECT 1 FROM identity_logout_events ev WHERE ev.issuer=s.issuer AND ev.closed_sid=s.sid)`, hash(c.Value)).Scan(&p.UserID, &p.SessionID, &p.AuthTime)
	if errors.Is(e, sql.ErrNoRows) {
		return p, ErrUnauthorized
	}
	if e != nil {
		return p, ErrSessionUnavailable
	}
	if owners := r.Header.Values("X-MossHubs-Expected-Owner"); len(owners) > 0 && (len(owners) != 1 || owners[0] != p.UserID) {
		return p, ErrUnauthorized
	}
	return p, nil
}
func (s *Service) loginSubject(ctx context.Context, issuer, subject, email string, verified bool) (string, error) {
	if !verified || subject == "" || email == "" {
		return "", ErrUnauthorized
	}
	var id string
	err := s.db.QueryRowContext(ctx, `SELECT u.id FROM identity_external e JOIN identity_users u ON u.id=e.user_id WHERE e.issuer=$1 AND e.subject=$2 AND u.access_status='active' AND e.email_norm=$3`, issuer, subject, strings.ToLower(strings.TrimSpace(email))).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrUnauthorized
	}
	return id, err
}

func must(k string) string {
	v := os.Getenv(k)
	if v == "" {
		log.Fatal("missing ", k)
	}
	return v
}
func connect(k string) *sql.DB {
	db, e := sql.Open("pgx", must(k))
	if e != nil || db.Ping() != nil {
		log.Fatal("database unavailable ", k)
	}
	return db
}
func main() {
	ctx := context.Background()
	s := &Service{db: connect("DATABASE_URL")}
	s.cfg.PublicOrigin = must("PUBLIC_ORIGIN")
	p, err := oidc.NewProvider(ctx, must("OIDC_ISSUER"))
	if err != nil {
		log.Fatal(err)
	}
	s.nativePassword = loadNativePassword(p, "")
	if s.nativePassword == nil {
		log.Fatal("configure OIDC client")
	}
	mux := http.NewServeMux()
	s.RegisterSupport(ctx, mux, connect("ACCOUNT_DATABASE_URL"))
	mux.HandleFunc("POST /v1/me/support/event", s.event)
	mux.HandleFunc("POST /auth/desktop/password", s.desktopPassword)
	mux.HandleFunc("GET /v1/me", func(w http.ResponseWriter, r *http.Request) {
		p, ok := s.accountPrincipal(w, r, false)
		if ok {
			consoleJSON(w, 200, map[string]string{"id": p.UserID})
		}
	})
	srv := http.Server{Addr: must("LISTEN"), Handler: mux, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 20 * time.Second, IdleTimeout: 60 * time.Second}
	log.Fatal(srv.ListenAndServe())
}
