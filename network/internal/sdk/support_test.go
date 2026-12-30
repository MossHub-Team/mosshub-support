package sdk

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"support.local/network/internal/control"
	"support.local/network/internal/transport"
)

func TestSupportTCPGrantAndEnd(t *testing.T) {
	// The embedded directory exposes loopback TCP addresses only inside this
	// test. The account service has its own external address projection.
	d := control.NewDirectory(control.Scope{
		Members: map[string]control.Member{
			"operator": {Owner: "staff", Session: "s1", Allowed: []control.Use{control.Support}},
			"customer": {Owner: "user", Session: "s2", Allowed: []control.Use{control.Support}},
		},
		Grants: []control.Grant{{A: "operator", B: "customer", Use: control.Support, Revision: 7}},
	})
	ctx, stop := context.WithTimeout(context.Background(), 15*time.Second)
	defer stop()
	launch := func(me, other string) *SupportLink {
		link, e := StartSupport(ctx, SupportConfig{
			Room: "accepted", Generation: 3, Staff: me == "operator",
			Network: transport.Network{Loopback: true, IPv4Only: true, DisableICE: true},
			Control: control.ClientFunc(func(ctx context.Context, q control.Request) (control.Reply, error) {
				r, e := d.For(me).Call(ctx, q)
				for _, p := range r.Peers {
					r.External = append(r.External, control.ExternalBinding{
						Alias: p.Key.Alias, RoomID: "accepted", Version: 3, Use: control.Support, Entry: "support",
						PeerID: other, Provider: other == "operator", Grant: p.Access[control.Support],
					})
				}
				return r, e
			}),
		})
		if e != nil {
			t.Fatal(e)
		}
		t.Cleanup(link.Close)
		return link
	}
	receiver := launch("customer", "operator")
	staff := launch("operator", "customer")
	for {
		a, b := receiver.Status(), staff.Status()
		if a.State == "open" && b.State == "open" {
			break
		}
		if a.State == "closed" || b.State == "closed" || ctx.Err() != nil {
			t.Fatalf("open %s/%s %s/%s", a.State, a.Code, b.State, b.Code)
		}
		time.Sleep(20 * time.Millisecond)
	}
	f := SupportFrame{Channel: "chat", Data: []byte("test")}
	if !staff.Send([]SupportFrame{f}).OK {
		t.Fatal("send")
	}
	f.Data[0] = '!'
	for {
		p := receiver.Poll(ctx, 150*time.Millisecond)
		if len(p.Frames) > 0 {
			if len(p.Frames) != 1 || string(p.Frames[0].Data) != "test" || p.Path != "direct" {
				t.Fatal("frame changed")
			}
			break
		}
		if p.State == "closed" || ctx.Err() != nil {
			t.Fatal("no delivery")
		}
	}
	d.Change(func(scope *control.Scope) { scope.Grants = nil })
	for _, s := range []*SupportLink{receiver, staff} {
		select {
		case <-s.Done():
		case <-ctx.Done():
			t.Fatal("stale grant still connected")
		}
		if s.Send([]SupportFrame{f}).OK {
			t.Fatal("sent to former participant")
		}
	}
}

func TestSupportRoomAndPolicy(t *testing.T) {
	cfg := SupportConfig{Room: "room", Generation: 11, Staff: true}
	b := control.ExternalBinding{Alias: "endpoint", Entry: "support", PeerID: "visitor", RoomID: "room", Version: 11, Grant: 1, Use: control.Support}
	if !cfg.matches(b) {
		t.Fatal("valid binding refused")
	}
	for _, change := range []func(*control.ExternalBinding){
		func(v *control.ExternalBinding) { v.RoomID = "other" },
		func(v *control.ExternalBinding) { v.Version++ },
		func(v *control.ExternalBinding) { v.Provider = true },
		func(v *control.ExternalBinding) { v.Grant = 0 },
		func(v *control.ExternalBinding) { v.RelationshipID = "friend" },
		func(v *control.ExternalBinding) { v.ListingID = "listing" },
		func(v *control.ExternalBinding) { v.Use = control.Use("friend.read") },
		func(v *control.ExternalBinding) { v.Entry = "square" },
	} {
		bad := b
		change(&bad)
		if cfg.matches(bad) {
			t.Fatal("cross-room binding accepted")
		}
	}
	cfg.Control = control.ClientFunc(func(context.Context, control.Request) (control.Reply, error) {
		return control.Reply{Changed: true, Peers: []control.Peer{{Access: map[control.Use]uint64{control.Support: 1}}}}, nil
	})
	if _, e := cfg.call(context.Background(), control.Request{}); !errors.Is(e, control.ErrDenied) {
		t.Fatal("missing binding accepted")
	}
	for _, p := range []control.Policy{{Core: true}, {Manual: "unversioned"}, {ManualVersion: 4}, {Public: true, Manual: "id", ManualVersion: 1}} {
		cfg.Policy = p
		if _, e := StartSupport(context.Background(), cfg); !errors.Is(e, control.ErrInvalid) {
			t.Fatal("unsafe policy accepted")
		}
	}
	dir := t.TempDir()
	if !LocalSupportPolicy(dir).Public {
		t.Fatal("no default for first-time guest")
	}
	path := filepath.Join(dir, "mosshub-sdk", "own", "state")
	if e := os.MkdirAll(path, 0700); e != nil {
		t.Fatal(e)
	}
	for body, want := range map[string]control.Policy{
		`{"network":{"directOnly":true}}`:             {},
		`{"network":{"manual":"choice","version":5}}`: {Manual: "choice", ManualVersion: 5},
		`{"network":{"manual":"old"}}`:                {},
		`{`:                                           {},
	} {
		if e := os.WriteFile(filepath.Join(path, "local.json"), []byte(body), 0600); e != nil {
			t.Fatal(e)
		}
		if LocalSupportPolicy(dir) != want {
			t.Fatal("routing changed on unpaired start")
		}
	}
}

func TestSupportBatchAndTerminalOrder(t *testing.T) {
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	s := &SupportLink{ctx: ctx, cancel: cancel, status: SupportUpdate{State: "open", OK: true}}
	file := SupportFrame{Channel: "file", Binary: true, Data: bytes.Repeat([]byte{25}, supportFrameMax)}
	chat := SupportFrame{Channel: "chat", Data: []byte("x")}
	tool := SupportFrame{Channel: "assist", Data: []byte("y")}
	for _, bad := range [][]SupportFrame{
		{file, file, file, chat}, {file, {Channel: "bad", Data: []byte{}}},
		{file, {Channel: "chat", Data: []byte{0xff}}},
		{{Channel: "file", Binary: true, Data: make([]byte, supportFrameMax+1)}},
	} {
		if r := s.Send(bad); r.OK || r.Code != "invalid" || s.sendCount != 0 {
			t.Fatal("partial batch")
		}
	}
	if !s.Send([]SupportFrame{file, file, file}).OK || !s.Send([]SupportFrame{chat, tool}).OK {
		t.Fatal("accepted batch")
	}
	for _, k := range []string{"chat", "file", "assist", "file", "file"} {
		f, ok := s.nextSupport()
		if !ok || f.Channel != k {
			t.Fatal("lost fair lane scheduling")
		}
	}
	s.status.Buffered = supportQueueMax - 1
	if v := s.Send([]SupportFrame{chat, file}); v.Code != "busy" || v.OK {
		t.Fatal("not backpressured")
	}
	if _, ok := s.nextSupport(); ok {
		t.Fatal("busy admitted a prefix")
	}
	s.recvQ = []SupportFrame{file, file, file, tool}
	s.recvBytes = supportBatchMax + 1
	s.finish(control.ErrConflict)
	if v := s.Poll(ctx, 0); v.State != "open" || len(v.Frames) != 3 {
		t.Fatal("first batch stranded")
	}
	if v := s.Poll(ctx, 0); v.State != "closed" || v.Code != "stale" || len(v.Frames) != 1 || v.Frames[0].Channel != "assist" {
		t.Fatal("terminal receipt lost")
	}
	if len(s.Poll(ctx, 0).Frames) != 0 {
		t.Fatal("repeated receipt")
	}
	s.polledOpen = false
	s.recvQ = []SupportFrame{chat}
	s.recvBytes = 1
	if v := s.Poll(ctx, 0); v.State != "open" || len(v.Frames) != 1 {
		t.Fatal("close before first poll lost first message")
	}
	if s.Poll(ctx, 0).State != "closed" {
		t.Fatal("missing close")
	}
}
