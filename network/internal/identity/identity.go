// Package identity binds ephemeral TLS identities to an already authenticated
// device directory. A self-signed leaf is trusted ONLY as the exact leaf
// returned by the account control plane, never on first contact.
package identity

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"errors"
	"math/big"
	"time"
)

var ErrMismatch = errors.New("identity.mismatch")
var ErrExpired = errors.New("identity.expired")

const Lifetime = 24 * time.Hour

// ID is a random per-instance transport alias, not the account or device id.
func ID() string { var b [16]byte; rand.Read(b[:]); return hex.EncodeToString(b[:]) }
func ValidID(s string) bool {
	if len(s) != 32 {
		return false
	}
	for _, c := range s {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

type Public struct {
	Alias string `json:"alias"`
	DER   []byte `json:"certificate"`
}

func (p Public) Same(q Public) bool { return p.Alias == q.Alias && bytes.Equal(p.DER, q.DER) }
func (p Public) Name() string       { return p.Alias + ".mossnet.invalid" }
func (p Public) Parse(now time.Time) (*x509.Certificate, error) {
	if !ValidID(p.Alias) || len(p.DER) > 900 {
		return nil, ErrMismatch
	}
	c, e := x509.ParseCertificate(p.DER)
	if e != nil || c.IsCA || len(c.DNSNames) != 1 || c.DNSNames[0] != p.Name() || len(c.IPAddresses)+len(c.URIs)+len(c.EmailAddresses) != 0 || c.Subject.CommonName != p.Name() || !bytes.Equal(c.RawIssuer, c.RawSubject) || c.NotAfter.Sub(c.NotBefore) > Lifetime+5*time.Minute || c.KeyUsage != x509.KeyUsageDigitalSignature {
		return nil, ErrMismatch
	}
	k, ok := c.PublicKey.(*ecdsa.PublicKey)
	if !ok || k.Curve != elliptic.P256() {
		return nil, ErrMismatch
	}
	if c.CheckSignature(c.SignatureAlgorithm, c.RawTBSCertificate, c.Signature) != nil {
		return nil, ErrMismatch
	}
	if now.Before(c.NotBefore) || !now.Before(c.NotAfter) {
		return nil, ErrExpired
	}
	return c, nil
}

type Credential struct {
	Public Public
	cert   tls.Certificate
	signer crypto.Signer
}

func New(now time.Time) (*Credential, error) {
	k, e := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if e != nil {
		return nil, e
	}
	return FromSigner(k, now)
}

// The supplied key must be dedicated to transport. The account/Keystore
// signing key is used by the host only, to bind the registration body.
func FromSigner(k crypto.Signer, now time.Time) (*Credential, error) {
	if k == nil {
		return nil, ErrMismatch
	}
	p := Public{Alias: ID()}
	sn, e := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 126))
	if e != nil {
		return nil, e
	}
	tmpl := &x509.Certificate{SerialNumber: sn.Add(sn, big.NewInt(1)), Subject: pkix.Name{CommonName: p.Name()}, DNSNames: []string{p.Name()}, NotBefore: now.Add(-2 * time.Minute), NotAfter: now.Add(Lifetime), BasicConstraintsValid: true, KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth}}
	p.DER, e = x509.CreateCertificate(rand.Reader, tmpl, tmpl, k.Public(), k)
	if e != nil {
		return nil, e
	}
	leaf, e := p.Parse(now)
	if e != nil {
		return nil, e
	}
	return &Credential{Public: p, signer: k, cert: tls.Certificate{Certificate: [][]byte{p.DER}, PrivateKey: k, Leaf: leaf}}, nil
}
func (c *Credential) Expires() time.Time { return c.cert.Leaf.NotAfter }
func (c *Credential) Sign(body []byte) ([]byte, error) {
	h := sha256.Sum256(body)
	return c.signer.Sign(rand.Reader, h[:], crypto.SHA256)
}
func (p Public) Verify(body, sig []byte, now time.Time) error {
	cert, e := p.Parse(now)
	if e != nil {
		return e
	}
	if cert.CheckSignature(x509.ECDSAWithSHA256, body, sig) != nil {
		return ErrMismatch
	}
	return nil
}
func (c *Credential) base(proto string) *tls.Config {
	return &tls.Config{Certificates: []tls.Certificate{c.cert}, MinVersion: tls.VersionTLS13, NextProtos: []string{proto}, SessionTicketsDisabled: true}
}
func (c *Credential) Client(target Public, proto string) (*tls.Config, error) {
	leaf, e := target.Parse(time.Now())
	if e != nil {
		return nil, e
	}
	cfg := c.base(proto)
	cfg.ServerName = target.Name()
	cfg.RootCAs = x509.NewCertPool()
	cfg.RootCAs.AddCert(leaf)
	cfg.VerifyConnection = func(s tls.ConnectionState) error {
		if s.NegotiatedProtocol != proto || len(s.PeerCertificates) != 1 || !leaf.Equal(s.PeerCertificates[0]) {
			return ErrMismatch
		}
		return nil
	}
	return cfg, nil
}

// Server returns a config for a snapshot of authorized client leaves. An
// application admission check is still required after the TLS handshake.
func (c *Credential) Server(peers []Public, proto string) (*tls.Config, error) {
	cfg := c.base(proto)
	cfg.ClientAuth = tls.RequireAndVerifyClientCert
	cfg.ClientCAs = x509.NewCertPool()
	pins := map[string]*x509.Certificate{}
	now := time.Now()
	for _, p := range peers {
		leaf, e := p.Parse(now)
		if e != nil {
			continue
		}
		pins[p.Name()] = leaf
		cfg.ClientCAs.AddCert(leaf)
	}
	if len(pins) == 0 {
		return nil, ErrMismatch
	}
	cfg.VerifyConnection = func(s tls.ConnectionState) error {
		if s.ServerName != c.Public.Name() || s.NegotiatedProtocol != proto || len(s.PeerCertificates) != 1 {
			return ErrMismatch
		}
		leaf := s.PeerCertificates[0]
		pinned := pins[leaf.Subject.CommonName]
		if pinned == nil || !pinned.Equal(leaf) {
			return ErrMismatch
		}
		return nil
	}
	return cfg, nil
}
