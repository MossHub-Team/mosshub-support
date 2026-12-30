package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"sync"
	"time"

	"github.com/google/uuid"
	"support.local/network/internal/control"
	"support.local/network/internal/sdk"
	"support.local/network/internal/transport"
)

type supportHost struct {
	owner       *Options
	mu          sync.Mutex
	closed      bool
	live        [2]*supportSession
	retired     [2][32]supportIdentity
	nextRetired [2]int
}
type supportIdentity struct {
	ID         string `json:"id"`
	Device     string `json:"device"`
	Room       string `json:"room"`
	Generation uint64 `json:"generation"`
}
type supportCommand struct {
	supportIdentity
	Staff  *bool              `json:"staff"`
	Action string             `json:"action"`
	Wait   int                `json:"waitMs"`
	Frames []sdk.SupportFrame `json:"frames"`
	Seq    uint64             `json:"seq"`
	Status int                `json:"status"`
	Reply  json.RawMessage    `json:"reply"`
}

func supportUUID(id string) bool {
	v, err := uuid.Parse(id)
	return err == nil && v != uuid.Nil && v.String() == id
}

func supportError(code string) sdk.SupportUpdate {
	return sdk.SupportUpdate{State: "closed", Code: code}
}

type supportSession struct {
	supportIdentity
	ctx     context.Context
	stop    context.CancelFunc
	link    *sdk.SupportLink
	mu      sync.Mutex
	count   uint64
	work    chan *supportCall
	pending map[uint64]*supportCall
}
type supportCall struct {
	seq     uint64
	request control.Request
	result  chan supportResult
	ctx     context.Context
	taken   bool
}
type supportResult struct {
	reply control.Reply
	err   error
}
type supportNext struct {
	sdk.SupportUpdate
	Seq     uint64          `json:"seq"`
	Network control.Request `json:"network"`
}

func (h *supportHost) close() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.closed = true
	for i, s := range h.live {
		if s != nil {
			s.close()
			h.live[i] = nil
		}
	}
}
func (s *supportSession) close() { s.stop(); s.link.Close() }

func (h *supportHost) handle(ctx context.Context, raw json.RawMessage) any {
	var p supportCommand
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if dec.Decode(&p) != nil || dec.Decode(new(any)) != io.EOF || p.Staff == nil || !supportUUID(p.ID) ||
		!supportUUID(p.Room) || !supportUUID(p.Device) || p.Generation == 0 || p.Wait < 0 || p.Wait > 1000 {
		return supportError("invalid")
	}
	i := 0
	if *p.Staff {
		i = 1
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return supportError("stale")
	}
	s := h.live[i]
	if p.Action == "close" {
		h.retired[i][h.nextRetired[i]] = p.supportIdentity
		h.nextRetired[i] = (h.nextRetired[i] + 1) % len(h.retired[i])
		if s != nil && s.supportIdentity == p.supportIdentity {
			s.close()
			h.live[i] = nil
		}
		h.mu.Unlock()
		return sdk.SupportUpdate{OK: true, State: "closed"}
	}
	if p.Action == "start" {
		defer h.mu.Unlock()
		for _, old := range h.retired[i] {
			if old == p.supportIdentity {
				return supportError("stale")
			}
		}
		if s != nil {
			if s.supportIdentity == p.supportIdentity {
				return s.link.Status()
			}
			if s.ID == p.ID {
				return supportError("stale")
			}
			if s.link.Status().State != "closed" {
				return supportError("busy")
			}
			s.close()
		}
		policy := sdk.LocalSupportPolicy(h.owner.Directory)
		life, cancel := context.WithCancel(ctx)
		s = &supportSession{supportIdentity: p.supportIdentity, ctx: life, stop: cancel, work: make(chan *supportCall, 12), pending: make(map[uint64]*supportCall)}
		netopt := transport.Network{Loopback: h.owner.LoopbackOnly}
		if !h.owner.DisableSTUN && len(h.owner.STUN) > 0 && transport.ValidSTUN(h.owner.STUN[0]) {
			netopt.STUN = h.owner.STUN[0]
		}
		// The support link must honor changes such as switching to direct-only,
		// even while a file is in flight. Detaching sync alone is not logout.
		routing := func() control.Policy {
			return sdk.LocalSupportPolicy(h.owner.Directory)
		}
		var ctl control.Client = s
		if h.owner.DisableSTUN || h.owner.STUN != nil {
			ctl = control.ClientFunc(func(ctx context.Context, q control.Request) (control.Reply, error) {
				r, e := s.Call(ctx, q)
				r.STUN = ""
				return r, e
			})
		}
		link, err := sdk.StartSupport(life, sdk.SupportConfig{Control: ctl, Room: p.Room, Generation: p.Generation, Staff: *p.Staff, Network: netopt, Policy: policy, Routing: routing})
		if err != nil {
			cancel()
			return supportError("invalid")
		}
		s.link = link
		h.live[i] = s
		go func() { <-link.Done(); cancel() }()
		return link.Status()
	}
	h.mu.Unlock()
	if s == nil || s.supportIdentity != p.supportIdentity {
		return supportError("stale")
	}
	wait := time.Duration(p.Wait) * time.Millisecond
	switch p.Action {
	case "poll":
		return s.link.Poll(ctx, wait)
	case "send":
		return s.link.Send(p.Frames)
	case "next":
		return s.next(ctx, wait)
	case "complete":
		return s.complete(p)
	}
	return supportError("invalid")
}

// Call implements control.Client without a login cookie. Only the original
// native account component runs the HTTP request, in this room and role.
// Each delivery has a single pending receiver. A late response cannot become
// the answer to a new operation, even with the same room and generation.
func (s *supportSession) Call(ctx context.Context, q control.Request) (control.Reply, error) {
	if q.Action == "leave" && s.ctx.Err() != nil {
		return control.Reply{}, context.Canceled
	}
	call := &supportCall{ctx: ctx, request: q, result: make(chan supportResult, 1)}
	s.mu.Lock()
	if len(s.pending) >= cap(s.work) {
		s.mu.Unlock()
		return control.Reply{}, control.ErrBusy
	}
	s.count++
	call.seq = s.count
	s.pending[call.seq] = call
	s.mu.Unlock()
	defer func() { s.mu.Lock(); delete(s.pending, call.seq); s.mu.Unlock() }()
	select {
	case <-s.ctx.Done():
		return control.Reply{}, s.ctx.Err()
	case <-ctx.Done():
		return control.Reply{}, ctx.Err()
	case s.work <- call:
	}
	select {
	case <-s.ctx.Done():
		return control.Reply{}, s.ctx.Err()
	case <-ctx.Done():
		return control.Reply{}, ctx.Err()
	case r := <-call.result:
		return r.reply, r.err
	}
}
func (s *supportSession) next(ctx context.Context, wait time.Duration) any {
	var timer <-chan time.Time
	if wait > 0 {
		t := time.NewTimer(wait)
		defer t.Stop()
		timer = t.C
	}
	for {
		var c *supportCall
		select {
		case c = <-s.work:
		default:
			if wait == 0 || s.link.Status().State == "closed" {
				return s.link.Status()
			}
			select {
			case <-s.ctx.Done():
				return s.link.Status()
			case <-ctx.Done():
				return s.link.Status()
			case <-timer:
				return s.link.Status()
			case c = <-s.work:
			}
		}
		s.mu.Lock()
		active := s.pending[c.seq] == c && c.ctx.Err() == nil && s.ctx.Err() == nil
		if active {
			c.taken = true
		}
		s.mu.Unlock()
		if active {
			return supportNext{s.link.Status(), c.seq, c.request}
		}
	}
}
func (s *supportSession) complete(p supportCommand) sdk.SupportUpdate {
	var r supportResult
	switch p.Status {
	case 200:
		if len(p.Reply) == 0 || json.Unmarshal(p.Reply, &r.reply) != nil || r.reply.V != control.Version {
			r.err = control.ErrInvalid
		}
	case 400, 422:
		r.err = control.ErrInvalid
	case 401, 403:
		r.err = control.ErrDenied
	case 409, 410:
		r.err = control.ErrConflict
	case 404, 405:
		r.err = control.ErrUnsupported
	case 429:
		r.err = control.ErrBusy
	default:
		r.err = control.ErrUnavailable
	}
	s.mu.Lock()
	c := s.pending[p.Seq]
	if c == nil || !c.taken || c.ctx.Err() != nil || s.ctx.Err() != nil {
		s.mu.Unlock()
		return supportError("stale")
	}
	delete(s.pending, p.Seq)
	c.result <- r
	s.mu.Unlock()
	return s.link.Status()
}
