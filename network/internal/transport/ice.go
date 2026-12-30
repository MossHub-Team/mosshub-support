package transport

import (
	"context"
	"net"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
	"support.local/network/internal/sessiondesc"
)

const hello = "mn-ready/1"
const data = "mn-stream/1"

var stunURI = regexp.MustCompile("^stun:([a-zA-Z0-9][a-zA-Z0-9.-]{0,252}|\\[[a-fA-F0-9:]+\\])(:([0-9]{1,5}))?$")

func ValidSTUN(s string) bool {
	m := stunURI.FindStringSubmatch(s)
	if m == nil {
		return false
	}
	if m[3] == "" {
		return true
	}
	p, err := strconv.ParseUint(m[3], 10, 16)
	return err == nil && p != 0
}

type ICE struct {
	pc            *webrtc.PeerConnection
	local, remote Addr
	net           Network
	ready, done   chan struct{}
	once, up      sync.Once
	size          atomic.Int32
	active        atomic.Int32
	last          atomic.Int64
	max           int32
	Accept        func(net.Conn, Leg)
	Change        func(Leg)
}

func NewICE(local, remote string, network Network, accept func(net.Conn, Leg), change func(Leg)) (*ICE, error) {
	if network.DisableICE || network.IPv4Only && network.IPv6Only {
		return nil, ErrPath
	}
	cfg := webrtc.Configuration{}
	if !network.LAN && !network.Loopback && network.STUN != "" {
		if !ValidSTUN(network.STUN) {
			return nil, ErrBadCandidate
		}
		cfg.ICEServers = []webrtc.ICEServer{{URLs: []string{network.STUN}}}
	}
	var s webrtc.SettingEngine
	if network.Datagrams != nil {
		s.SetNet(network.Datagrams)
	}
	s.DetachDataChannels()
	s.EnableDataChannelBlockWrite(true)
	s.SetICETimeouts(8*time.Second, 15*time.Second, 3*time.Second)
	s.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	s.SetIncludeLoopbackCandidate(network.Loopback)
	s.SetInterfaceFilter(network.allowsIF)
	var types []webrtc.NetworkType
	if !network.IPv6Only {
		types = append(types, webrtc.NetworkTypeUDP4)
	}
	if !network.IPv4Only {
		types = append(types, webrtc.NetworkTypeUDP6)
	}
	s.SetNetworkTypes(types)
	ipFilter := func(ip net.IP) bool { a, ok := netip.AddrFromSlice(ip); return ok && network.Allowed(a) }
	s.SetIPFilter(ipFilter)
	s.SetRemoteIPFilter(ipFilter)
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(s)).NewPeerConnection(cfg)
	if err != nil {
		return nil, err
	}
	t := &ICE{pc: pc, local: Addr(local), remote: Addr(remote), net: network, ready: make(chan struct{}), done: make(chan struct{}), max: 32, Accept: accept, Change: change}
	t.size.Store(FrameSize)
	t.touch()
	pc.OnConnectionStateChange(func(st webrtc.PeerConnectionState) {
		if st == webrtc.PeerConnectionStateFailed || st == webrtc.PeerConnectionStateClosed {
			go t.Close()
		}
	})
	pc.SCTP().Transport().ICETransport().OnSelectedCandidatePairChange(func(pair *webrtc.ICECandidatePair) {
		info, e := t.pair(pair)
		if e != nil {
			go t.Close()
			return
		}
		if t.Change != nil {
			t.Change(info)
		}
	})
	pc.OnDataChannel(func(d *webrtc.DataChannel) {
		if !d.Ordered() || d.MaxRetransmits() != nil || d.MaxPacketLifeTime() != nil || d.Label() != data && d.Label() != hello {
			_ = d.Close()
			return
		}
		d.OnOpen(func() {
			leg, e := t.Leg()
			if e != nil {
				go t.Close()
				return
			}
			if d.Label() == hello {
				if _, e = d.DetachWithDeadline(); e != nil {
					go t.Close()
					return
				}
				t.up.Do(func() { close(t.ready) })
				return
			}
			if t.Accept == nil {
				_ = d.Close()
				return
			}
			c, e := t.detach(d)
			if e != nil {
				_ = d.Close()
				return
			}
			go t.Accept(c, leg)
		})
	})
	return t, nil
}
func (t *ICE) Leg() (Leg, error) {
	pair, e := t.pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
	if e != nil {
		return Leg{}, ErrNoPair
	}
	return t.pair(pair)
}
func (t *ICE) pair(p *webrtc.ICECandidatePair) (Leg, error) {
	if p == nil || p.Local == nil || p.Remote == nil {
		return Leg{}, ErrNoPair
	}
	var l Leg
	for _, c := range []*webrtc.ICECandidate{p.Local, p.Remote} {
		a, e := netip.ParseAddr(c.Address)
		if e != nil || !t.net.Allowed(a) || !candidate(c.Typ.String()) || c.Protocol != webrtc.ICEProtocolUDP {
			return l, ErrBadCandidate
		}
		family := 4
		if a.Is6() {
			family = 6
		}
		if l.Family != 0 && l.Family != family {
			return l, ErrBadCandidate
		}
		l.Family = family
	}
	l.Kind = "ice"
	l.Local = p.Local.Typ.String()
	l.Remote = p.Remote.Typ.String()
	return l, nil
}

func (t *ICE) remoteSDP(raw string, kind webrtc.SDPType) error {
	if !sessiondesc.Valid(raw, kind.String()) {
		return ErrBadCandidate
	}
	count, media := 0, 0
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		switch {
		case strings.HasPrefix(line, "m="):
			if !strings.HasPrefix(line, "m=application ") || !strings.Contains(line, "UDP/DTLS/SCTP webrtc-datachannel") {
				return ErrBadCandidate
			}
			media++
		case strings.HasPrefix(line, "a=max-message-size:"):
			n, e := strconv.ParseUint(strings.TrimPrefix(line, "a=max-message-size:"), 10, 32)
			if e != nil {
				return ErrBadCandidate
			}
			if n > 0 && n < FrameSize {
				t.size.Store(int32(n))
			}
		case strings.HasPrefix(line, "a=candidate:"):
			f := strings.Fields(line)
			if len(f) < 8 || !strings.EqualFold(f[2], "udp") || f[6] != "typ" || !candidate(f[7]) {
				return ErrBadCandidate
			}
			a, e := netip.ParseAddr(f[4])
			if e != nil || !t.net.Allowed(a) || t.net.LAN && f[7] != "host" {
				return ErrBadCandidate
			}
			count++
		}
	}
	if count == 0 || count > 64 || media != 1 {
		return ErrBadCandidate
	}
	return t.pc.SetRemoteDescription(webrtc.SessionDescription{Type: kind, SDP: raw})
}
func (t *ICE) gather(ctx context.Context, d webrtc.SessionDescription) (string, error) {
	done := webrtc.GatheringCompletePromise(t.pc)
	if e := t.pc.SetLocalDescription(d); e != nil {
		return "", e
	}
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case <-t.done:
		return "", net.ErrClosed
	case <-done:
	}
	desc := t.pc.LocalDescription()
	if desc == nil || !strings.Contains(desc.SDP, "a=candidate:") {
		return "", ErrNoPair
	}
	result, ok := sessiondesc.Fit(desc.SDP, desc.Type.String())
	if !ok {
		return "", ErrBadCandidate
	}
	return result, nil
}
func (t *ICE) Offer(ctx context.Context) (string, error) {
	d, e := t.pc.CreateDataChannel(hello, nil)
	if e != nil {
		return "", e
	}
	d.OnOpen(func() {
		if _, e := d.DetachWithDeadline(); e != nil {
			go t.Close()
			return
		}
		if _, e := t.Leg(); e != nil {
			go t.Close()
			return
		}
		t.up.Do(func() { close(t.ready) })
	})
	desc, e := t.pc.CreateOffer(nil)
	if e != nil {
		return "", e
	}
	return t.gather(ctx, desc)
}
func (t *ICE) Answer(ctx context.Context, offer string) (string, error) {
	if e := t.remoteSDP(offer, webrtc.SDPTypeOffer); e != nil {
		return "", e
	}
	d, e := t.pc.CreateAnswer(nil)
	if e != nil {
		return "", e
	}
	return t.gather(ctx, d)
}
func (t *ICE) Confirm(sdp string) error { return t.remoteSDP(sdp, webrtc.SDPTypeAnswer) }
func (t *ICE) Wait(ctx context.Context) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.done:
		return ErrNoPair
	case <-t.ready:
		_, e := t.Leg()
		return e
	}
}
func (t *ICE) detach(d *webrtc.DataChannel) (net.Conn, error) {
	if t.active.Add(1) > t.max {
		t.active.Add(-1)
		return nil, ErrPath
	}
	raw, e := d.DetachWithDeadline()
	if e != nil {
		t.active.Add(-1)
		return nil, e
	}
	t.touch()
	return &stream{ReadWriteCloserDeadliner: raw, local: t.local, remote: t.remote, size: int(t.size.Load()), onClose: func() { t.touch(); t.active.Add(-1) }}, nil
}
func (t *ICE) Open(ctx context.Context) (net.Conn, error) {
	if e := t.Wait(ctx); e != nil {
		return nil, e
	}
	d, e := t.pc.CreateDataChannel(data, nil)
	if e != nil {
		return nil, e
	}
	type result struct {
		c net.Conn
		e error
	}
	ch := make(chan result)
	stop := make(chan struct{})
	defer close(stop)
	d.OnOpen(func() {
		c, e := t.detach(d)
		select {
		case ch <- result{c, e}:
		case <-stop:
			if c != nil {
				c.Close()
			}
		}
	})
	select {
	case r := <-ch:
		if r.e != nil {
			_ = d.Close()
		}
		return r.c, r.e
	case <-t.done:
		_ = d.Close()
		return nil, net.ErrClosed
	case <-ctx.Done():
		_ = d.Close()
		return nil, ctx.Err()
	}
}
func (t *ICE) touch() { t.last.Store(time.Now().UnixNano()) }
func (t *ICE) Idle(now time.Time, d time.Duration) bool {
	return t.active.Load() == 0 && now.Sub(time.Unix(0, t.last.Load())) > d
}
func (t *ICE) Close() error {
	var e error
	t.once.Do(func() { close(t.done); e = t.pc.Close() })
	return e
}
func (t *ICE) Done() <-chan struct{} { return t.done }
