package control

import (
	"context"
	"encoding/json"
	"sync"
	"time"
)

// Directory is the embeddable single-process control plane. Production
// MossHub serializes State.Apply in the existing account transaction.
// Scope is supplied only by the application, never set via the network.
type Directory struct {
	mu            sync.Mutex
	state         State
	scope         Scope
	calls, rx, tx uint64
}

func NewDirectory(scope Scope) *Directory { return &Directory{scope: scope} }
func (d *Directory) Change(f func(*Scope)) {
	d.mu.Lock()
	defer d.mu.Unlock()
	f(&d.scope)
	d.scope.Revision++
}
func (d *Directory) Stats() (uint64, uint64, uint64) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.calls, d.rx, d.tx
}
func (d *Directory) For(device string) Client {
	return ClientFunc(func(ctx context.Context, r Request) (Reply, error) {
		if ctx.Err() != nil {
			return Reply{}, ctx.Err()
		}
		b, e := json.Marshal(r)
		if e != nil {
			return Reply{}, ErrInvalid
		}
		req, e := Decode(b)
		if e != nil {
			return Reply{}, e
		}
		d.mu.Lock()
		defer d.mu.Unlock()
		scope := d.scope
		scope.Self = device
		res, e := d.state.Apply(scope, req, time.Now())
		d.calls++
		d.rx += uint64(len(b))
		out, _ := json.Marshal(res)
		d.tx += uint64(len(out))
		var copy Reply
		if json.Unmarshal(out, &copy) != nil {
			return Reply{}, ErrInvalid
		}
		return copy, e
	})
}
