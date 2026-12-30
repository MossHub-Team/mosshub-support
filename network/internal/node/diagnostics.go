package node

import (
	"context"
	"errors"
	"sync/atomic"
	"time"

	"support.local/network/internal/control"
)

// Local history is deliberately small and expires with this device instance.
// Positions and flow numbers are local counters, not peer or operation ids.
const recentLimit = 64

type history struct {
	next    uint64
	records [recentLimit]Event
}
type Activity struct {
	Cursor uint64
	Gap    bool
	Events []Event
}

// Recent reads a bounded page and indicates when the caller needs Stats to
// recover a missed update. A cursor from a restarted host can also be ahead.
func (n *Node) Recent(after uint64) Activity {
	n.mu.Lock()
	defer n.mu.Unlock()
	end := n.history.next
	page := Activity{Cursor: end}
	oldest := end - min(end, uint64(recentLimit))
	if after < oldest || after > end {
		after = oldest
		page.Gap = true
	}
	page.Events = make([]Event, 0, end-after)
	for i := after; i < end; i++ {
		page.Events = append(page.Events, n.history.records[i%recentLimit])
	}
	return page
}

// Traffic distinguishes end-to-end stream payload from the encasing
// relay leg. Neither includes a claim about radio or billable network bytes.
type traffic struct{ read, written, legRead, legWritten atomic.Int64 }

func (c *Conn) account(rx, tx int64) {
	s := &c.n.usage
	if c.peer.Use == control.Relay {
		if rx > 0 {
			s.legRead.Add(rx)
		}
		if tx > 0 {
			s.legWritten.Add(tx)
		}
	} else {
		if rx > 0 {
			s.read.Add(rx)
		}
		if tx > 0 {
			s.written.Add(tx)
		}
	}
}

type traceKey struct{}
type trace struct {
	flow uint64
	leg  string
}

func traced(ctx context.Context, flow uint64, leg string) context.Context {
	return context.WithValue(ctx, traceKey{}, trace{flow, leg})
}
func details(ctx context.Context) trace {
	v, _ := ctx.Value(traceKey{}).(trace)
	return v
}

// Attach a coarse failure location while preserving errors.Is/As on the
// original exception. Do not expose the underlying error string to observers.
type location struct {
	leg, stage, kind string
	cause            error
}

func (l *location) Error() string { return l.leg + "." + l.stage }
func (l *location) Unwrap() error { return l.cause }
func at(e error, leg, stage, kind string) error {
	if e == nil {
		return nil
	}
	return &location{leg, stage, kind, e}
}
func locate(e error) (leg, stage, kind string) {
	var l *location
	if errors.As(e, &l) {
		return l.leg, l.stage, l.kind
	}
	return
}

// CloseSource is local transport evidence only. In particular an ordinary
// stream close says nothing about success or cancellation of a remote job.
func (c *Conn) CloseSource() string {
	p := c.endedBy.Load()
	if p == nil {
		return ""
	}
	return *p
}
func (n *Node) noteControl(folded bool, err error) {
	n.mu.Lock()
	n.stats.Control++
	if folded {
		n.stats.Folded++
	}
	if err != nil {
		n.stats.ControlFailures++
	}
	n.mu.Unlock()
}
func (n *Node) pushLocked(ev *Event) {
	ev.Sequence = n.history.next + 1
	if ev.Network == 0 {
		ev.Network = n.stats.Network
	}
	n.history.records[n.history.next%recentLimit] = *ev
	n.history.next++
	n.stats.Cursor = n.history.next
	if ev.Outcome == "failed" && ev.Reason != "cancelled" {
		n.stats.LatestIssue = Issue{At: ev.At, Stage: ev.Stage, Reason: ev.Reason, Kind: ev.Kind, Leg: ev.Leg, RetryClass: ev.RetryClass, Flow: ev.Flow}
	}
}

type Issue struct {
	At                                   time.Time
	Stage, Reason, Kind, Leg, RetryClass string
	Flow                                 uint64
}
