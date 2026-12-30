// Package wire implements the bounded setup protocol. Never read ahead into
// the following TLS stream, even when READY and ClientHello share a packet.
package wire

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"unicode/utf8"
)

const Limit = 4096

var ErrFrame = errors.New("invalid control frame")

func consume(d *json.Decoder, level int) error {
	if level > 12 {
		return ErrFrame
	}
	t, e := d.Token()
	if e != nil {
		return ErrFrame
	}
	switch t {
	case json.Delim('{'):
		seen := map[string]bool{}
		for d.More() {
			tok, e := d.Token()
			k, ok := tok.(string)
			if e != nil || !ok || len(k) > 90 || seen[strings.ToLower(k)] {
				return ErrFrame
			}
			seen[strings.ToLower(k)] = true
			if e = consume(d, level+1); e != nil {
				return e
			}
		}
		if v, e := d.Token(); e != nil || v != json.Delim('}') {
			return ErrFrame
		}
	case json.Delim('['):
		for d.More() {
			if e = consume(d, level+1); e != nil {
				return e
			}
		}
		if v, e := d.Token(); e != nil || v != json.Delim(']') {
			return ErrFrame
		}
	default:
		if level == 0 {
			return ErrFrame
		}
	}
	return nil
}

func Decode(b []byte, v any, max int) error {
	if len(b) == 0 || len(b) > max || !utf8.Valid(b) {
		return ErrFrame
	}
	b = bytes.TrimSpace(b)
	if len(b) == 0 || b[0] != '{' {
		return ErrFrame
	}
	d := json.NewDecoder(bytes.NewReader(b))
	d.UseNumber()
	if consume(d, 0) != nil {
		return ErrFrame
	}
	if _, err := d.Token(); err != io.EOF {
		return ErrFrame
	}
	d = json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	if d.Decode(v) != nil {
		return ErrFrame
	}
	return nil
}

func Read(r io.Reader, v any) error {
	var h [4]byte
	if _, e := io.ReadFull(r, h[:]); e != nil {
		return e
	}
	n := binary.BigEndian.Uint32(h[:])
	if n == 0 || n > Limit {
		return ErrFrame
	}
	b := make([]byte, n)
	if _, e := io.ReadFull(r, b); e != nil {
		return e
	}
	return Decode(b, v, Limit)
}

func Write(w io.Writer, v any) error {
	b, e := json.Marshal(v)
	if e != nil || len(b) > Limit {
		return ErrFrame
	}
	buf := make([]byte, 4+len(b))
	binary.BigEndian.PutUint32(buf, uint32(len(b)))
	copy(buf[4:], b)
	n, e := w.Write(buf)
	if e == nil && n != len(buf) {
		e = io.ErrShortWrite
	}
	return e
}
