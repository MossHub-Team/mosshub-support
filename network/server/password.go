package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

type nativePasswordProvider struct {
	oauth          oauth2.Config
	verifier       *oidc.IDTokenVerifier
	logoutVerifier *oidc.IDTokenVerifier
}

var nativeTokenHTTP = &http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
	return http.ErrUseLastResponse
}}

func loadNativePassword(p *oidc.Provider, browserID string) *nativePasswordProvider {
	id, secret := strings.TrimSpace(os.Getenv("MOBILE_PASSWORD_CLIENT_ID")), os.Getenv("MOBILE_PASSWORD_CLIENT_SECRET")
	if id == "" || id == browserID || len(secret) < 24 {
		return nil
	}
	endpoint := p.Endpoint()
	endpoint.AuthStyle = oauth2.AuthStyleInHeader
	return &nativePasswordProvider{
		oauth:          oauth2.Config{ClientID: id, ClientSecret: secret, Endpoint: endpoint, Scopes: []string{"openid", "email", "profile"}},
		verifier:       p.Verifier(&oidc.Config{ClientID: id}),
		logoutVerifier: p.Verifier(&oidc.Config{ClientID: id, SkipExpiryCheck: true}),
	}
}

type nativeLoginInput struct {
	Account   string `json:"account"`
	Password  string `json:"password"`
	TOTP      string `json:"totp"`
	DeviceKey string `json:"device_key"`
}

type nativeGrant struct {
	IDToken      string `json:"id_token"`
	RefreshToken string `json:"refresh_token"`
	ExpiresIn    int64  `json:"expires_in"`
	Error        string `json:"error"`
	Description  string `json:"error_description"`
	Subject      string `json:"subject"`
}

func (n *nativePasswordProvider) exchange(ctx context.Context, input nativeLoginInput) (nativeGrant, int) {
	grant := nativeGrant{}
	body := url.Values{"grant_type": {"password"}, "scope": {strings.Join(n.oauth.Scopes, " ")},
		"username": {input.Account}, "password": {input.Password}}
	if input.TOTP != "" {
		body.Set("totp", input.TOTP)
	}
	r, err := http.NewRequestWithContext(ctx, http.MethodPost, n.oauth.Endpoint.TokenURL, strings.NewReader(body.Encode()))
	if err != nil {
		return grant, http.StatusServiceUnavailable
	}
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	r.Header.Set("Accept", "application/json")
	r.SetBasicAuth(n.oauth.ClientID, n.oauth.ClientSecret)
	res, err := nativeTokenHTTP.Do(r)
	if err != nil {
		return grant, http.StatusServiceUnavailable
	}
	defer res.Body.Close()
	if json.NewDecoder(io.LimitReader(res.Body, 128*1024)).Decode(&grant) != nil {
		return nativeGrant{}, http.StatusServiceUnavailable
	}
	return grant, res.StatusCode
}

func nativeLoginError(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]string{"error": code})
}

func readNativeLogin(w http.ResponseWriter, r *http.Request) (nativeLoginInput, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, 8192)
	var input nativeLoginInput
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		nativeLoginError(w, http.StatusBadRequest, "invalid_input")
		return input, false
	}
	return input, true
}
func (s *Service) desktopPassword(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	input, ok := readNativeLogin(w, r)
	if !ok {
		return
	}
	if input.DeviceKey != "" || !strings.Contains(input.Account, "@") {
		nativeLoginError(w, http.StatusBadRequest, "invalid_input")
		return
	}
	s.nativePasswordLogin(w, r, input, "desktop")
}
func (s *Service) nativePasswordLogin(w http.ResponseWriter, r *http.Request, input nativeLoginInput, clientKind string) {
	w.Header().Set("Cache-Control", "no-store")
	if s.nativePassword == nil {
		nativeLoginError(w, http.StatusServiceUnavailable, "unavailable")
		return
	}
	input.Account = strings.TrimSpace(input.Account)
	if input.Account == "" || len(input.Account) > 320 || input.Password == "" || len(input.Password) > 1024 ||
		len(input.TOTP) > 12 || strings.ContainsAny(input.TOTP, " \r\n\t") {
		nativeLoginError(w, http.StatusBadRequest, "invalid_input")
		return
	}
	grant, status := s.nativePassword.exchange(r.Context(), input)
	if status != http.StatusOK {
		switch {
		case grant.Error == "mfa_required" && input.TOTP == "":
			nativeLoginError(w, http.StatusUnauthorized, "mfa_required")
		case grant.Error == "invalid_grant" && grant.Description == "Account is not fully set up":
			nativeLoginError(w, http.StatusUnauthorized, "account_not_ready")
		case grant.Error == "invalid_grant" || grant.Error == "mfa_required":
			nativeLoginError(w, http.StatusUnauthorized, "invalid_credentials")
		default:
			nativeLoginError(w, http.StatusServiceUnavailable, "unavailable")
		}
		return
	}
	id, err := s.nativePassword.verifier.Verify(r.Context(), grant.IDToken)
	var claims struct {
		SID           string          `json:"sid"`
		AuthTime      int64           `json:"auth_time"`
		Email         string          `json:"email"`
		EmailVerified bool            `json:"email_verified"`
		AZP           string          `json:"azp"`
		AMR           json.RawMessage `json:"amr"`
	}
	clientID := s.nativePassword.oauth.ClientID
	if err != nil || id.Subject == "" || id.Claims(&claims) != nil || claims.SID == "" ||
		(claims.AZP != "" && claims.AZP != clientID) || (len(id.Audience) > 1 && claims.AZP != clientID) {
		nativeLoginError(w, http.StatusUnauthorized, "account_not_ready")
		return
	}
	user, err := s.loginSubject(r.Context(), id.Issuer, id.Subject, claims.Email, claims.EmailVerified)
	if errors.Is(err, ErrUnauthorized) {
		nativeLoginError(w, http.StatusUnauthorized, "account_not_ready")
		return
	}
	if err != nil {
		nativeLoginError(w, http.StatusServiceUnavailable, "unavailable")
		return
	}
	authTime := id.IssuedAt
	if claims.AuthTime != 0 {
		authTime = time.Unix(claims.AuthTime, 0)
	}
	session := random()
	ttl := 30 * 24 * time.Hour
	kind := "desktop_password"
	expires := time.Now().Add(ttl)
	var cipher string
	var renewAt *time.Time
	device := r.Header.Get("X-MossHub-Device")
	proof := ""
	if passwordAndOTP(claims.AMR) {
		proof = "password_2fa"
	}
	result, err := s.db.ExecContext(r.Context(), `INSERT INTO identity_sessions
		(token_hash,user_id,issuer,subject,sid,auth_time,expires_at,authz_version,oidc_refresh_cipher,oidc_refresh_after,client_kind,oidc_client_kind,
			login_ip,login_time_zone,login_method,login_device_id,desktop_login_proof)
		SELECT $1,id,$3,$4,$5,$6,$7,authz_version,$8,$9,$10,$15,$11,$12,$13,$14,$16 FROM identity_users WHERE id=$2 AND access_status='active'
		AND (tokens_valid_after IS NULL OR $6>=date_trunc('second',tokens_valid_after)+interval '1 second')`,
		hash(session), user, id.Issuer, id.Subject, claims.SID, authTime, expires, cipher, renewAt, clientKind,
		"", "", "password", device, kind, proof)
	if err != nil {
		nativeLoginError(w, http.StatusServiceUnavailable, "unavailable")
		return
	}
	count, _ := result.RowsAffected()
	if count != 1 {
		nativeLoginError(w, http.StatusUnauthorized, "account_not_ready")
		return
	}
	consoleJSON(w, 200, map[string]any{"session": session, "expires_at": expires})
}
