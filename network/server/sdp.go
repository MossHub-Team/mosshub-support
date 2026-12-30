package main

import (
	"net/netip"
	"regexp"
	"strconv"
	"strings"
)

// The rendezvous accepts the common Pion/Chromium application-only profile,
// after ICE gathering. No media streams, relay candidates or application fields.
var (
	syncOriginLine  = regexp.MustCompile(`^o=- [0-9]{1,20} [0-9]{1,20} IN IP[46] [0-9A-Fa-f.:]{1,45}$`)
	syncConnection  = regexp.MustCompile(`^c=IN IP[46] [0-9A-Fa-f.:]{1,45}$`)
	syncMedia       = regexp.MustCompile(`^m=application [0-9]{1,5} UDP/DTLS/SCTP webrtc-datachannel$`)
	syncIceUser     = regexp.MustCompile(`^a=ice-ufrag:[A-Za-z0-9+/]{4,256}$`)
	syncIcePwd      = regexp.MustCompile(`^a=ice-pwd:[A-Za-z0-9+/]{22,256}$`)
	syncFingerprint = regexp.MustCompile(`^a=fingerprint:sha-256 ([a-fA-F0-9]{2}:){31}[a-fA-F0-9]{2}$`)
	syncAttr        = regexp.MustCompile(`^a=(group:BUNDLE [a-zA-Z0-9_-]{1,16}|msid-semantic: *WMS( \*)?|extmap-allow-mixed|ice-options:trickle( renomination)?|end-of-candidates|sendrecv|mid:[a-zA-Z0-9_-]{1,16}|max-message-size:[0-9]{1,10}|ice-lite|tls-id:[A-Za-z0-9+/]{1,64})$`)
	syncFoundation  = regexp.MustCompile(`^a=candidate:[a-zA-Z0-9+/]{1,32}$`)
	syncLocal       = regexp.MustCompile(`^[a-zA-Z0-9-]{1,63}\.local$`)
	syncUfrag       = regexp.MustCompile(`^[A-Za-z0-9+/]{4,256}$`)
)

func syncNumber(s string, bits int) bool { _, err := strconv.ParseUint(s, 10, bits); return err == nil }
func syncAddress(addr string) bool {
	ip, err := netip.ParseAddr(addr)
	return (err == nil && ip.Zone() == "") || syncLocal.MatchString(addr)
}
func syncCandidate(line string) bool {
	p := strings.Fields(line)
	if len(p) < 8 || len(p)%2 != 0 || !syncFoundation.MatchString(p[0]) ||
		(p[1] != "1" && p[1] != "2") || (!strings.EqualFold(p[2], "udp") && !strings.EqualFold(p[2], "tcp")) ||
		!syncNumber(p[3], 32) || !syncAddress(p[4]) || !syncNumber(p[5], 16) || p[6] != "typ" ||
		(p[7] != "host" && p[7] != "srflx" && p[7] != "prflx") {
		return false
	}
	for i := 8; i < len(p); i += 2 {
		v := p[i+1]
		switch p[i] {
		case "raddr":
			if !syncAddress(v) {
				return false
			}
		case "rport", "generation", "network-id", "network-cost":
			if !syncNumber(v, 32) {
				return false
			}
		case "ufrag":
			if !syncUfrag.MatchString(v) {
				return false
			}
		case "tcptype":
			if v != "active" && v != "passive" && v != "so" {
				return false
			}
		default:
			return false
		}
	}
	return true
}
func syncDataChannel(raw, kind string) bool {
	if len(raw) > 16384 || !strings.HasPrefix(raw, "v=0") {
		return false
	}
	var media, setup, user, pwd, fp, port, origin bool
	candidates := 0
	for i, line := range strings.Split(strings.TrimSuffix(strings.ReplaceAll(raw, "\r\n", "\n"), "\n"), "\n") {
		if len(line) > 600 {
			return false
		}
		switch {
		case i == 0 && line == "v=0", line == "s=-", line == "t=0 0", syncConnection.MatchString(line), syncAttr.MatchString(line):
		case syncOriginLine.MatchString(line):
			origin = true
		case syncMedia.MatchString(line):
			if media {
				return false
			}
			media = true
		case syncIceUser.MatchString(line):
			user = true
		case syncIcePwd.MatchString(line):
			pwd = true
		case syncFingerprint.MatchString(line):
			fp = true
		case kind == "offer" && line == "a=setup:actpass", kind == "answer" && (line == "a=setup:active" || line == "a=setup:passive"):
			setup = true
		case strings.HasPrefix(line, "a=sctp-port:") && syncNumber(strings.TrimPrefix(line, "a=sctp-port:"), 16):
			port = true
		case media && strings.HasPrefix(line, "a=candidate:") && syncCandidate(line):
			candidates++
		default:
			return false
		}
	}
	return origin && media && setup && fp && user && pwd && port && candidates > 0
}
