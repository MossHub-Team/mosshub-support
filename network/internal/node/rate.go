package node

import (
	"sync"
	"time"

	"support.local/network/internal/control"
	"support.local/network/internal/route"
)

// goodput observes useful stream bytes on an already admitted path. It
// deliberately ignores single reads, short bursts and quiet intervals.
// It is not probe traffic and is not used for billing or completion.
type goodput struct {
	mu          sync.Mutex
	began, last time.Time
	bytes       int64
}

func (w *goodput) measure(now time.Time, size int64) int64 {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.began.IsZero() || now.Sub(w.last) > 3*time.Second || now.Before(w.last) {
		w.began = now
		w.last = now
		w.bytes = 0
		return 0
	}
	w.last = now
	w.bytes += size
	elapsed := now.Sub(w.began)
	if w.bytes < 128<<10 || elapsed < 200*time.Millisecond {
		return 0
	}
	rate := int64(float64(w.bytes) / elapsed.Seconds())
	w.began = now
	w.bytes = 0
	return rate
}
func (c *Conn) sampleRate(n int, rx bool, now time.Time) {
	if c.via == "" || c.peer.Direction != "out" || c.peer.Use == control.Relay {
		return
	}
	window := &c.upload
	if rx {
		window = &c.download
	}
	measured := window.measure(now, int64(n))
	if measured <= 0 {
		return
	}
	o := c.n
	o.mu.Lock()
	defer o.mu.Unlock()
	if c.path.Network == o.stats.Network && o.peers[c.via].Access[control.Relay] > 0 {
		r := o.scores[c.via]
		if r.BytesPerSecond > 0 {
			measured = (r.BytesPerSecond*3 + measured) / 4
		}
		r.BytesPerSecond = measured
		o.scores[c.via] = r
	}
}

// Load means this installation's occupied paths on this operator. No relay
// reports the identity, traffic estimate or budget of unrelated users.
func (n *Node) scoresLocked() map[string]route.Score {
	scores := make(map[string]route.Score, len(n.scores))
	for k, v := range n.scores {
		scores[k] = v
	}
	for c := range n.conns {
		if c.via != "" && c.peer.Use != control.Relay {
			s := scores[c.via]
			s.Load++
			scores[c.via] = s
		}
	}
	return scores
}
