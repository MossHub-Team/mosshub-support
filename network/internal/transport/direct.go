package transport

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"time"

	pion "github.com/pion/transport/v5"
	"github.com/wlynxg/anet"
)

var ErrPath = errors.New("transport.path")
var ErrBadCandidate = errors.New("transport.candidate")
var ErrNoPair = errors.New("transport.no_pair")

// Leg is safe to include in local diagnostics. It deliberately contains no
// IPs, hostnames, SDP, account ids, or relay tickets.
type Leg struct {
	Kind   string `json:"kind"`
	Family int    `json:"family"`
	Local  string `json:"local,omitempty"`
	Remote string `json:"remote,omitempty"`
	Reused bool   `json:"reused,omitempty"`
}

func (l Leg) Valid() bool {
	if l.Family != 4 && l.Family != 6 {
		return false
	}
	if l.Kind == "tcp" {
		return l.Local == "" && l.Remote == ""
	}
	return l.Kind == "ice" && candidate(l.Local) && candidate(l.Remote)
}
func candidate(s string) bool { return s == "host" || s == "srflx" || s == "prflx" }
func TCPInfo(c net.Conn) Leg {
	l := Leg{Kind: "tcp", Family: 4}
	if a, ok := c.RemoteAddr().(*net.TCPAddr); ok && a.IP.To4() == nil {
		l.Family = 6
	}
	return l
}

type Network struct {
	// Datagrams optionally binds Pion to a host-supplied network. It is not a
	// rendezvous parameter. The default nil uses the OS network.
	Datagrams              pion.Net `json:"-"`
	LAN, Loopback          bool
	DisableTCP, DisableICE bool
	IPv4Only, IPv6Only     bool
	Interfaces             []string
	LocalPrefixes          []netip.Prefix
	STUN                   string
}

func (n Network) Allowed(addr netip.Addr) bool {
	a := addr.Unmap()
	if !a.IsValid() || a.IsUnspecified() || a.IsMulticast() || a.IsLinkLocalUnicast() || a.Zone() != "" || a.Is4() && n.IPv6Only || a.Is6() && n.IPv4Only {
		return false
	}
	if n.Loopback {
		return a.IsLoopback()
	}
	if a.IsLoopback() || !a.IsGlobalUnicast() {
		return false
	}
	if n.LAN {
		if !a.IsPrivate() {
			return false
		}
		for _, p := range n.LocalPrefixes {
			if p.IsValid() && p.Contains(a) {
				return true
			}
		}
		return false
	}
	return true
}
func (n Network) WithLocalInterfaces() Network {
	n.LocalPrefixes = nil
	ifs, _ := anet.Interfaces()
	for _, it := range ifs {
		if it.Flags&net.FlagUp == 0 || !n.allowsIF(it.Name) {
			continue
		}
		a, _ := anet.InterfaceAddrsByInterface(&it)
		for _, v := range a {
			if p, e := netip.ParsePrefix(v.String()); e == nil && p.Addr().IsPrivate() {
				n.LocalPrefixes = append(n.LocalPrefixes, p.Masked())
			}
		}
	}
	return n
}
func (n Network) allowsIF(name string) bool {
	if len(n.Interfaces) == 0 {
		return true
	}
	for _, v := range n.Interfaces {
		if v == name {
			return true
		}
	}
	return false
}
func (n Network) AllowsPeer(addr net.Addr) bool {
	a, ok := addr.(*net.TCPAddr)
	return ok && n.Allowed(a.AddrPort().Addr())
}

// DialTCP staggers address families. Every address comes from the verified
// directory; a remote command never supplies a free-form dial target.
func (n Network) DialTCP(ctx context.Context, addresses []netip.AddrPort, verify func(context.Context, net.Conn) (net.Conn, error)) (net.Conn, Leg, error) {
	if n.DisableTCP {
		return nil, Leg{}, ErrNoPair
	}
	var v4, v6 []netip.AddrPort
	for _, p := range addresses {
		if p.Port() < 1024 || !n.Allowed(p.Addr()) {
			continue
		}
		if p.Addr().Is4() {
			v4 = append(v4, p)
		} else {
			v6 = append(v6, p)
		}
	}
	if len(v4)+len(v6) == 0 {
		return nil, Leg{}, ErrNoPair
	}
	all := make([]netip.AddrPort, 0, len(v4)+len(v6))
	for len(v4)+len(v6) > 0 {
		if len(v6) > 0 {
			all = append(all, v6[0])
			v6 = v6[1:]
		}
		if len(v4) > 0 {
			all = append(all, v4[0])
			v4 = v4[1:]
		}
	}
	cctx, cancel := context.WithCancel(ctx)
	defer cancel()
	type result struct {
		c net.Conn
		l Leg
		e error
	}
	ch := make(chan result)
	start := func(addr netip.AddrPort) {
		go func() {
			dialer := net.Dialer{KeepAlive: 30 * time.Second}
			if len(n.Interfaces) != 0 {
				found := false
				for _, p := range n.Interfaces {
					it, e := interfaceByName(p)
					if e != nil {
						continue
					}
					addrs, _ := anet.InterfaceAddrsByInterface(it)
					for _, a := range addrs {
						if ip, e := netip.ParsePrefix(a.String()); e == nil && ip.Addr().Is4() == addr.Addr().Is4() && n.Allowed(ip.Addr()) {
							dialer.LocalAddr = net.TCPAddrFromAddrPort(netip.AddrPortFrom(ip.Addr(), 0))
							found = true
							break
						}
					}
					if found {
						break
					}
				}
				if !found {
					select {
					case ch <- result{e: ErrNoPair}:
					case <-cctx.Done():
					}
					return
				}
			}
			raw, err := dialer.DialContext(cctx, "tcp", addr.String())
			var l Leg
			var c net.Conn
			if err == nil {
				l = TCPInfo(raw)
				if verify != nil {
					c, err = verify(cctx, raw)
				} else {
					c = raw
				}
				if err != nil {
					raw.Close()
					c = nil
				}
			}
			select {
			case ch <- result{c, l, err}:
			case <-cctx.Done():
				if c != nil {
					c.Close()
				}
			}
		}()
	}
	timer := time.NewTimer(0)
	defer timer.Stop()
	pending := 0
	var last error = ErrNoPair
	for len(all)+pending > 0 {
		select {
		case <-ctx.Done():
			return nil, Leg{}, ctx.Err()
		case <-timer.C:
			if len(all) > 0 {
				start(all[0])
				pending++
				all = all[1:]
				if len(all) > 0 {
					timer.Reset(250 * time.Millisecond)
				}
			}
		case r := <-ch:
			pending--
			if r.e == nil {
				return r.c, r.l, nil
			}
			last = errors.Join(last, r.e)
			if len(all) > 0 {
				timer.Reset(0)
			}
		}
	}
	return nil, Leg{}, last
}
