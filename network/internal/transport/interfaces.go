package transport

import (
	"net"
	"net/netip"
	"slices"

	"github.com/wlynxg/anet"
)

func interfaceByName(name string) (*net.Interface, error) {
	list, err := anet.Interfaces()
	if err != nil {
		return nil, err
	}
	for i := range list {
		if list[i].Name == name && list[i].Flags&net.FlagUp != 0 {
			return &list[i], nil
		}
	}
	return nil, ErrNoPair
}

// Accept only local addresses on the interfaces selected by the host.
// Do not expand an unavailable interface to the OS default.
func (n Network) Owns(addr net.Addr) bool {
	if !n.AllowsPeer(addr) {
		return false
	}
	if len(n.Interfaces) == 0 {
		return true
	}
	local := addr.(*net.TCPAddr).AddrPort().Addr().Unmap()
	for _, name := range n.Interfaces {
		it, err := interfaceByName(name)
		if err != nil {
			continue
		}
		addrs, _ := anet.InterfaceAddrsByInterface(it)
		for _, a := range addrs {
			if p, err := netip.ParsePrefix(a.String()); err == nil && local == p.Addr().Unmap() {
				return true
			}
		}
	}
	return false
}

// LocalTCP proposes a bounded set of local bind addresses. A caller must opt
// in to a public listener by passing explicit TCP addresses to Node.Open.
func (n Network) LocalTCP() []string {
	if n.DisableTCP {
		return nil
	}
	if n.Loopback {
		if n.IPv6Only {
			if n.Owns(&net.TCPAddr{IP: net.IPv6loopback}) {
				return []string{"[::1]:0"}
			}
			return nil
		}
		if n.Owns(&net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)}) {
			return []string{"127.0.0.1:0"}
		}
		return nil
	}
	n = n.WithLocalInterfaces()
	local, _ := anet.Interfaces()
	var v4, v6 []string
	for _, i := range local {
		if i.Flags&net.FlagUp == 0 || i.Flags&net.FlagLoopback != 0 || !n.allowsIF(i.Name) {
			continue
		}
		addresses, _ := anet.InterfaceAddrsByInterface(&i)
		for _, a := range addresses {
			p, e := netip.ParsePrefix(a.String())
			if e != nil || !p.Addr().IsPrivate() || !n.Allowed(p.Addr()) {
				continue
			}
			s := netip.AddrPortFrom(p.Addr(), 0).String()
			if p.Addr().Is4() {
				if !slices.Contains(v4, s) {
					v4 = append(v4, s)
				}
			} else if !slices.Contains(v6, s) {
				v6 = append(v6, s)
			}
		}
	}
	return append(v4[:min(len(v4), 2)], v6[:min(len(v6), 2)]...)
}
