// Package transport carries ordered streams. This adapter follows the
// existing MossHub 16 KiB framing convention, independent of file chunk size.
package transport

import (
	"errors"
	"io"
	"net"
	"os"
	"sync"
	"time"

	"github.com/pion/datachannel"
)

const FrameSize = 16384

type Addr string

func (Addr) Network() string  { return "mossnet" }
func (a Addr) String() string { return string(a) }

type stream struct {
	datachannel.ReadWriteCloserDeadliner
	local, remote Addr
	r, w          sync.Mutex
	buf           [FrameSize]byte
	tail          []byte
	final         error
	size          int
	closed        sync.Once
	onClose       func()
}

func (s *stream) LocalAddr() net.Addr  { return s.local }
func (s *stream) RemoteAddr() net.Addr { return s.remote }
func (s *stream) SetDeadline(t time.Time) error {
	return errors.Join(s.SetReadDeadline(t), s.SetWriteDeadline(t))
}
func (s *stream) Close() error {
	var err error
	s.closed.Do(func() {
		if s.onClose != nil {
			s.onClose()
		}
		err = s.ReadWriteCloserDeadliner.Close()
	})
	return err
}
func unwrapTimeout(e error) error {
	if errors.Is(e, os.ErrDeadlineExceeded) {
		return os.ErrDeadlineExceeded
	}
	return e
}
func (s *stream) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	s.r.Lock()
	defer s.r.Unlock()
	if len(s.tail) == 0 {
		if s.final != nil {
			e := s.final
			s.final = nil
			return 0, e
		}
		n, e := s.ReadWriteCloserDeadliner.Read(s.buf[:])
		if n == 0 {
			if e == nil {
				e = io.ErrNoProgress
			}
			return 0, unwrapTimeout(e)
		}
		s.tail = s.buf[:n]
		s.final = unwrapTimeout(e)
	}
	n := copy(p, s.tail)
	s.tail = s.tail[n:]
	return n, nil
}
func (s *stream) Write(p []byte) (int, error) {
	s.w.Lock()
	defer s.w.Unlock()
	total := 0
	for len(p) > 0 {
		want := min(len(p), s.size)
		n, e := s.ReadWriteCloserDeadliner.Write(p[:want])
		total += n
		if e != nil {
			return total, unwrapTimeout(e)
		}
		if n != want {
			return total, io.ErrShortWrite
		}
		p = p[n:]
	}
	return total, nil
}
