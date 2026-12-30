package relay

import (
	"context"
	"errors"
	"net"
	"time"

	"support.local/network/internal/identity"
	"support.local/network/internal/transport"
	"support.local/network/internal/wire"
)

var (
	ErrDenied  = errors.New("admit.denied")
	ErrBusy    = errors.New("admit.busy")
	ErrExpired = errors.New("join.expired")
	ErrPair    = errors.New("join.mismatch")
	ErrSlow    = errors.New("bridge.slow_writer")
	ErrStopped = errors.New("bridge.stopped")
)

type Endpoint struct {
	Alias string `json:"alias"`
	Epoch uint64 `json:"epoch"`
}
type Ticket struct {
	V        int      `json:"v"`
	Kind     string   `json:"kind"`
	ID       string   `json:"id"`
	A        Endpoint `json:"a"`
	B        Endpoint `json:"b"`
	C        Endpoint `json:"c"`
	Service  string   `json:"service"`
	Revision uint64   `json:"revision"`
}
type frame struct {
	Ticket
	Role        string           `json:"role,omitempty"`
	Reservation string           `json:"reservation,omitempty"`
	Reason      string           `json:"reason,omitempty"`
	Legs        [2]transport.Leg `json:"legs,omitempty"`
}
type Receipt struct {
	Reservation string
	Legs        [2]transport.Leg
}

func remoteError(r string) error {
	switch r {
	case "expired":
		return ErrExpired
	case "busy":
		return ErrBusy
	case "quota":
		return ErrQuota
	case "ledger":
		return ErrStorage
	case "denied":
		return ErrDenied
	case "stopped":
		return ErrStopped
	}
	return ErrPair
}

// Serve owns a mutually authenticated dedicated leg until shutdown.
func Join(ctx context.Context, c net.Conn, t Ticket, a bool) (Receipt, error) {
	var out Receipt
	if ctx.Err() != nil {
		return out, ctx.Err()
	}
	done := make(chan struct{})
	stop := context.AfterFunc(ctx, func() { _ = c.SetDeadline(time.Now()); close(done) })
	defer func() {
		if !stop() {
			<-done
		}
	}()
	role := "b"
	if a {
		role = "a"
	}
	t.Kind = "reserve"
	t.V = 1
	f := frame{Ticket: t, Role: role}
	if e := wire.Write(c, f); e != nil {
		return out, e
	}
	var r frame
	if e := wire.Read(c, &r); e != nil {
		return out, e
	}
	if r.Kind == "reject" {
		return out, remoteError(r.Reason)
	}
	f.Kind = "reserved"
	f.Reservation = r.Reservation
	if r != f || !identity.ValidID(r.Reservation) {
		return out, ErrPair
	}
	f.Kind = "join"
	if e := wire.Write(c, f); e != nil {
		return out, e
	}
	r = frame{}
	if e := wire.Read(c, &r); e != nil {
		return out, e
	}
	f.Kind = "ready"
	f.Legs = r.Legs
	if r != f || !r.Legs[0].Valid() || !r.Legs[1].Valid() {
		return out, ErrPair
	}
	return Receipt{r.Reservation, r.Legs}, nil
}

var ErrQuota = errors.New("bridge.quota")
var ErrStorage = errors.New("bridge.ledger")
