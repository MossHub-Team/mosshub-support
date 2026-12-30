package node

import (
	"net"
	"net/netip"
	"slices"
	"time"

	"support.local/network/internal/control"
)

// Desktop interface notifications are not guaranteed. Mobile also calls
// NetworkChanged on the platform callback, independently of any open view.
const interfacePoll = 30 * time.Second

func (n *Node) ackBinding(b *control.Bindings) {
	if b == nil {
		return
	}
	n.mu.Lock()
	if n.bindPending == b {
		n.bindPending = nil
	}
	n.mu.Unlock()
}

// Do not restart the device or give up its role on an interface change.
// Keep the port for retained addresses and publish the new endpoint set in
// an existing poll. An old reply can only acknowledge its own generation.
func (n *Node) refreshSockets(notified bool) {
	n.bindMu.Lock()
	defer n.bindMu.Unlock()
	n.mu.Lock()
	if n.ctx.Err() != nil || n.draining || !n.cfg.LocalTCP {
		n.mu.Unlock()
		return
	}
	nw, epoch := n.network, n.stats.Network
	prev := slices.Clone(n.sockets)
	n.mu.Unlock()
	if nw.LAN {
		nw = nw.WithLocalInterfaces()
	}
	want := nw.LocalTCP()
	next := make([]net.Listener, 0, len(want))
	var add, remove []net.Listener
	for _, l := range prev {
		a := l.Addr().(*net.TCPAddr).AddrPort().Addr()
		if slices.Contains(want, netip.AddrPortFrom(a, 0).String()) {
			next = append(next, l)
		} else {
			remove = append(remove, l)
		}
	}
	for _, ep := range want {
		addr, e := netip.ParseAddrPort(ep)
		if e != nil || !nw.Allowed(addr.Addr()) {
			continue
		}
		if slices.ContainsFunc(next, func(l net.Listener) bool { return addr.Addr() == l.Addr().(*net.TCPAddr).AddrPort().Addr() }) {
			continue
		}
		l, err := new(net.ListenConfig).Listen(n.ctx, "tcp", ep)
		if err != nil {
			n.failure("listen", "tcp", 0, err)
			continue
		}
		add = append(add, l)
		next = append(next, l)
	}
	n.mu.Lock()
	if n.ctx.Err() != nil || n.draining || n.stats.Network != epoch {
		n.mu.Unlock()
		for _, l := range add {
			l.Close()
		}
		return
	}
	if nw.LAN {
		n.network.LocalPrefixes = nw.LocalPrefixes
	}
	n.bindNext = time.Now().Add(interfacePoll)
	if len(add)+len(remove) == 0 {
		n.mu.Unlock()
		return
	}
	n.sockets = next
	n.bindSequence++
	if !notified {
		n.stats.Network++
	}
	seq := n.stats.Network
	b := &control.Bindings{Sequence: n.bindSequence, TCP: make([]netip.AddrPort, 0, len(next))}
	for _, l := range next {
		b.TCP = append(b.TCP, l.Addr().(*net.TCPAddr).AddrPort())
	}
	n.bindPending = b
	for _, l := range add {
		n.startLocked(func() { n.listenTCP(l) })
	}
	n.mu.Unlock()
	for _, l := range remove {
		l.Close()
	}
	n.emit(Event{Stage: "network", Outcome: "rebound", Epoch: seq})
	n.wakeup()
}
