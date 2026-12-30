// Package route selects paths inside the intersection of both endpoint
// policies. It never converts a business rejection to a network retry.
package route

import (
	"errors"
	"math/rand/v2"
	"sort"
	"sync"
	"time"

	"support.local/network/internal/control"
)

var ErrNoRelay = errors.New("dial.no_common_relay")

type Options struct {
	DirectOnly bool
	// Paid services must have been explicitly selected by both parties.
	// Supplying this field does not grant the entitlement on C.
	Manual      string
	Interactive bool
}
type Score struct {
	RTT                 time.Duration
	BytesPerSecond      int64
	Load                int
	Remaining           int64
	Successes, Failures int
}
type Option struct {
	Peer  control.Peer
	Score Score
}

func Select(self, target control.Peer, u control.Use, limits Options, peers []control.Peer, history map[string]Score) []Option {
	if limits.DirectOnly || self.LAN || target.LAN || u == control.Relay || u.Class() == "" || target.Access[u] == 0 {
		return nil
	}
	var out []Option
	for _, c := range peers {
		if c.LAN || !c.Offers(control.Relay) || c.Key.Alias == self.Key.Alias || c.Key.Alias == target.Key.Alias || c.Access[control.Relay] == 0 {
			continue
		}
		if !self.Policy.Allows(c.Route, u) || !target.Policy.Allows(c.Route, u) {
			continue
		}
		if c.Route.Class == control.Private && (u.Class() != "self" || c.ID == "" || target.ID == "") {
			continue
		}
		if c.Route.Class == control.Manual && c.Route.Service != limits.Manual {
			continue
		}
		if limits.Manual != "" && c.Route.Class != control.Manual {
			continue
		}
		if c.Route.Class == control.Public && limits.Manual != "" {
			continue
		}
		out = append(out, Option{Peer: c, Score: history[c.Key.Alias]})
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.Peer.Route.Class != b.Peer.Route.Class {
			return a.Peer.Route.Class == control.Private
		}
		if a.Score.Failures != b.Score.Failures {
			return a.Score.Failures < b.Score.Failures
		}
		if (a.Score.Successes > 0) != (b.Score.Successes > 0) {
			return a.Score.Successes > 0
		}
		if !limits.Interactive && a.Score.BytesPerSecond != b.Score.BytesPerSecond {
			return a.Score.BytesPerSecond > b.Score.BytesPerSecond
		}
		if a.Score.RTT != b.Score.RTT {
			return a.Score.RTT < b.Score.RTT
		}
		if a.Score.Load != b.Score.Load {
			return a.Score.Load < b.Score.Load
		}
		if a.Score.Remaining != b.Score.Remaining {
			return a.Score.Remaining > b.Score.Remaining
		}
		return a.Peer.Key.Alias < b.Peer.Key.Alias
	})
	return out[:min(2, len(out))]
}

func Backoff(attempt uint) time.Duration {
	d := min(time.Minute, time.Second<<min(attempt, 6))
	return d*3/4 + time.Duration(rand.Int64N(int64(d/4)+1))
}

// Recovery tracks probes separately from the committed route. Only operations
// with a durable checkpoint may change their data stream mid-transfer.
type Recovery struct {
	mu    sync.Mutex
	Since time.Time
	Count int
	Epoch uint64
}

func (r *Recovery) Observe(epoch uint64, ok bool, now time.Time, stability time.Duration) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if epoch < r.Epoch {
		return false
	}
	if epoch != r.Epoch || !ok {
		r.Count = 0
		r.Epoch = epoch
	}
	if !ok {
		return false
	}
	if r.Count == 0 {
		r.Since = now
	}
	r.Count++
	return r.Count >= 2 && now.Sub(r.Since) >= stability
}
func Due(pending, localBlocked bool, last time.Time, rtt time.Duration, now time.Time) bool {
	return pending && !localBlocked && !last.IsZero() && now.Sub(last) >= max(3*time.Second, 4*rtt)
}
