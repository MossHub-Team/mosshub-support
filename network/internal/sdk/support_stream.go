package sdk

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"time"
	"unicode/utf8"

	"support.local/network/internal/control"
	"support.local/network/internal/node"
)

// Keep the existing support protocols opaque, including their own message,
// file and tool receipts. Queue acceptance and transport pongs are not receipts.
type SupportFrame struct {
	Channel string `json:"channel"`
	Binary  bool   `json:"binary"`
	Data    []byte `json:"data"`
}
type SupportUpdate struct {
	OK       bool           `json:"ok"`
	State    string         `json:"state"`
	Code     string         `json:"code,omitempty"`
	Path     string         `json:"path,omitempty"`
	Frames   []SupportFrame `json:"frames,omitempty"`
	Buffered int            `json:"buffered"`
	RTT      int64          `json:"rttMs,omitempty"`
	UpKbps   int64          `json:"upKbps,omitempty"`
}

const (
	supportFrameMax   = 128 << 10
	supportBatchMax   = 384 << 10
	supportBatchCount = 64
	supportQueueMax   = 2 << 20
	supportQueueCount = 512
	supportPing       = 4
	supportPong       = 5
	supportBinary     = 0x80
	supportPingEvery  = 3 * time.Second
	supportTimeout    = 24 * time.Second
)

var supportNames = [...]string{"chat", "file", "assist"}

func supportLane(channel string) int {
	for i, name := range supportNames {
		if name == channel {
			return i
		}
	}
	return -1
}
func supportWake(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

func (s *SupportLink) Status() SupportUpdate {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.status
}

// Send accepts the whole batch, or none. A sender can safely retry busy;
// on an unknown outcome only the original business ledger can reconcile it.
func (s *SupportLink) Send(frames []SupportFrame) SupportUpdate {
	s.mu.Lock()
	defer s.mu.Unlock()
	v := s.status
	reject := func(code string) SupportUpdate { v.OK = false; v.Code = code; return v }
	if v.State != "open" || s.ctx.Err() != nil {
		if v.Code != "" {
			return reject(v.Code)
		}
		return reject("disconnected")
	}
	if len(frames) == 0 || len(frames) > supportBatchCount {
		return reject("invalid")
	}
	total := 0
	for _, f := range frames {
		total += len(f.Data)
		if supportLane(f.Channel) < 0 || f.Data == nil || len(f.Data) > supportFrameMax || total > supportBatchMax || !f.Binary && !utf8.Valid(f.Data) {
			return reject("invalid")
		}
	}
	if s.sendCount+len(frames) > supportQueueCount || s.status.Buffered+total > supportQueueMax {
		return reject("busy")
	}
	for _, f := range frames {
		lane := supportLane(f.Channel)
		f.Data = bytes.Clone(f.Data)
		s.sendQ[lane] = append(s.sendQ[lane], f)
	}
	s.sendCount += len(frames)
	s.status.Buffered += total
	supportWake(s.writable)
	return s.status
}

// Poll drains complete frames before reporting a terminal state. If a read
// got several batches followed by EOF, no frame should be stranded on close.
func (s *SupportLink) Poll(ctx context.Context, wait time.Duration) SupportUpdate {
	s.mu.Lock()
	if len(s.recvQ) == 0 && s.status.State != "closed" && wait > 0 {
		s.mu.Unlock()
		timer := time.NewTimer(min(wait, time.Second))
		select {
		case <-ctx.Done():
		case <-s.ctx.Done():
		case <-s.readable:
		case <-timer.C:
		}
		timer.Stop()
		s.mu.Lock()
	}
	defer s.mu.Unlock()
	v := s.status
	size := 0
	for len(s.recvQ) > 0 && len(v.Frames) < supportBatchCount {
		f := s.recvQ[0]
		if size+len(f.Data) > supportBatchMax {
			break
		}
		size += len(f.Data)
		v.Frames = append(v.Frames, f)
		s.recvQ[0] = SupportFrame{}
		s.recvQ = s.recvQ[1:]
	}
	if len(v.Frames) > 0 {
		s.recvBytes -= size
		supportWake(s.space)
		if (len(s.recvQ) > 0 || !s.polledOpen) && v.State == "closed" {
			v.State = "open"
			v.Code = ""
		}
	}
	if v.State == "open" {
		s.polledOpen = true
	}
	return v
}

// Frame tags 1..3 preserve one ordered queue per protocol. The high bit
// distinguishes binary from UTF-8. Control frames never enter those queues.
func (s *SupportLink) stream(conn *node.Conn) error {
	ctx, stop := context.WithCancel(s.ctx)
	defer stop()
	writer := make(chan error, 1)
	go func() {
		err := s.writeSupport(ctx, conn)
		writer <- err
		stop()
		_ = conn.SetReadDeadline(time.Now())
	}()
	err := s.readSupport(ctx, conn)
	stop()
	_ = conn.SetWriteDeadline(time.Now())
	ew := <-writer
	if ew != nil && !errors.Is(ew, context.Canceled) &&
		(errors.Is(err, context.Canceled) || errors.Is(err, net.ErrClosed) || errors.Is(err, io.EOF) || isSupportTimeout(err)) {
		return ew
	}
	return err
}
func isSupportTimeout(e error) bool {
	var ne net.Error
	return errors.As(e, &ne) && ne.Timeout()
}

func (s *SupportLink) readSupport(ctx context.Context, c *node.Conn) error {
	var head [5]byte
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		_ = c.SetReadDeadline(time.Now().Add(supportTimeout))
		if _, e := io.ReadFull(c, head[:]); e != nil {
			return e
		}
		size := binary.BigEndian.Uint32(head[1:])
		if head[0] == supportPing || head[0] == supportPong {
			if size != 8 {
				return errSupportProtocol
			}
			var b [8]byte
			if _, e := io.ReadFull(c, b[:]); e != nil {
				return e
			}
			ch := s.pong
			if head[0] == supportPong {
				ch = s.ack
			}
			select {
			case ch <- binary.BigEndian.Uint64(b[:]):
			case <-ctx.Done():
				return ctx.Err()
			default:
				return errSupportProtocol
			}
			continue
		}
		lane := int(head[0]&^supportBinary) - 1
		if lane < 0 || lane >= len(supportNames) || size > supportFrameMax {
			return errSupportProtocol
		}
		f := SupportFrame{Channel: supportNames[lane], Binary: head[0]&supportBinary != 0, Data: make([]byte, int(size))}
		if _, e := io.ReadFull(c, f.Data); e != nil {
			return e
		}
		if !f.Binary && !utf8.Valid(f.Data) {
			return errSupportProtocol
		}
		for {
			s.mu.Lock()
			if len(s.recvQ) < supportQueueCount && s.recvBytes+len(f.Data) <= supportQueueMax {
				s.recvQ = append(s.recvQ, f)
				s.recvBytes += len(f.Data)
				s.mu.Unlock()
				supportWake(s.readable)
				break
			}
			s.mu.Unlock()
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-c.Context().Done():
				return control.ErrOffline
			case <-s.space:
			}
		}
	}
}

func (s *SupportLink) nextSupport() (SupportFrame, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.sendQ {
		lane := (s.nextLane + i) % len(s.sendQ)
		if len(s.sendQ[lane]) == 0 {
			continue
		}
		f := s.sendQ[lane][0]
		s.sendQ[lane][0] = SupportFrame{}
		s.sendQ[lane] = s.sendQ[lane][1:]
		s.nextLane = (lane + 1) % len(s.sendQ)
		return f, true
	}
	return SupportFrame{}, false
}

func writeSupportFrame(c net.Conn, tag byte, data []byte) error {
	buf := make([]byte, 5+len(data))
	buf[0] = tag
	binary.BigEndian.PutUint32(buf[1:], uint32(len(data)))
	copy(buf[5:], data)
	_ = c.SetWriteDeadline(time.Now().Add(supportTimeout))
	n, e := c.Write(buf)
	if e == nil && n != len(buf) {
		return io.ErrShortWrite
	}
	return e
}

// One writer serializes headers and payloads. Probes are scheduled along
// with traffic, not only after every queued file has been sent. Rate is
// measured over byte deltas preceding confirmed probes, never synthesized.
func (s *SupportLink) writeSupport(ctx context.Context, c net.Conn) error {
	ticker := time.NewTicker(supportPingEvery)
	defer ticker.Stop()
	var seq, sent, sampled, confirmed uint64
	var outstanding bool
	var began, previous time.Time
	pulse := func(tag byte, value uint64) error {
		var data [8]byte
		binary.BigEndian.PutUint64(data[:], value)
		return writeSupportFrame(c, tag, data[:])
	}
	probe := func() error {
		if outstanding {
			if time.Since(began) >= supportTimeout {
				return context.DeadlineExceeded
			}
			return nil
		}
		seq++
		began = time.Now()
		sampled = sent
		outstanding = true
		return pulse(supportPing, seq)
	}
	if e := probe(); e != nil {
		return e
	}
	for {
		// Check control traffic between data writes to keep all lanes live.
		select {
		case <-ctx.Done():
			return ctx.Err()
		case v := <-s.pong:
			if e := pulse(supportPong, v); e != nil {
				return e
			}
		case v := <-s.ack:
			if !outstanding || v != seq {
				return errSupportProtocol
			}
			outstanding = false
			now := time.Now()
			s.mu.Lock()
			s.status.RTT = max(1, now.Sub(began).Milliseconds())
			if !previous.IsZero() {
				s.status.UpKbps = int64((sampled-confirmed)*8) / max(1, now.Sub(previous).Milliseconds())
			}
			s.mu.Unlock()
			previous = now
			confirmed = sampled
		case <-ticker.C:
			if e := probe(); e != nil {
				return e
			}
		case <-s.writable:
			f, ok := s.nextSupport()
			if !ok {
				continue
			}
			tag := byte(supportLane(f.Channel) + 1)
			if f.Binary {
				tag |= supportBinary
			}
			if e := writeSupportFrame(c, tag, f.Data); e != nil {
				return e
			}
			sent += uint64(len(f.Data))
			s.mu.Lock()
			if s.sendCount > 0 {
				s.sendCount--
				s.status.Buffered -= len(f.Data)
				if s.sendCount > 0 {
					supportWake(s.writable)
				}
			}
			s.mu.Unlock()
		}
	}
}
