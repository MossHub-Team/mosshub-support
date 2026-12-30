// Package sessiondesc admits a bounded, single Pion data-channel SDP.
// No media, arbitrary application attribute, candidate hostname or TURN
// endpoint can be used as a second message channel on the signalling service.
package sessiondesc

import (
	"net/netip"
	"regexp"
	"strconv"
	"strings"
)

const MaxBytes = 16 << 10
const MaxCandidates = 64

var (
	origin      = regexp.MustCompile(`^o=- [0-9]{1,20} [0-9]{1,20} IN IP[46] [0-9A-Fa-f.:]{1,45}$`)
	connection  = regexp.MustCompile(`^c=IN IP[46] [0-9A-Fa-f.:]{1,45}$`)
	channel     = regexp.MustCompile(`^m=application [0-9]{1,5} UDP/DTLS/SCTP webrtc-datachannel$`)
	fingerprint = regexp.MustCompile(`^a=fingerprint:sha-256 ([a-fA-F0-9]{2}:){31}[a-fA-F0-9]{2}$`)
	user        = regexp.MustCompile(`^a=ice-ufrag:[A-Za-z0-9+/]{4,256}$`)
	pwd         = regexp.MustCompile(`^a=ice-pwd:[A-Za-z0-9+/]{22,256}$`)
	attribute   = regexp.MustCompile(`^a=(group:BUNDLE [a-zA-Z0-9_-]{1,16}|msid-semantic: *WMS( \*)?|extmap-allow-mixed|ice-options:trickle( renomination)?|end-of-candidates|sendrecv|mid:[a-zA-Z0-9_-]{1,16}|ice-lite|tls-id:[A-Za-z0-9+/]{1,64})$`)
	foundation  = regexp.MustCompile(`^a=candidate:[a-zA-Z0-9+/]{1,32}$`)
	ufrag       = regexp.MustCompile(`^[A-Za-z0-9+/]{4,256}$`)
)

func number(v string, bits int, zero bool) bool {
	n, e := strconv.ParseUint(v, 10, bits)
	return e == nil && (zero || n > 0)
}
func address(v string, related bool) bool {
	a, e := netip.ParseAddr(v)
	return e == nil && !a.Is4In6() && a.Zone() == "" && !a.IsLinkLocalUnicast() &&
		!a.IsMulticast() && (related || !a.IsUnspecified()) && (a.IsGlobalUnicast() || a.IsLoopback() || related && a.IsUnspecified())
}
func candidate(line string) bool {
	p := strings.Split(line, " ")
	if len(p) < 8 || len(p) > 22 || len(p)%2 != 0 || !foundation.MatchString(p[0]) ||
		(p[1] != "1" && p[1] != "2") || !strings.EqualFold(p[2], "udp") || !number(p[3], 32, false) ||
		!address(p[4], false) || !number(p[5], 16, false) || p[6] != "typ" ||
		(p[7] != "host" && p[7] != "srflx" && p[7] != "prflx") {
		return false
	}
	seen := map[string]bool{}
	for i := 8; i < len(p); i += 2 {
		k, v := p[i], p[i+1]
		if seen[k] {
			return false
		}
		seen[k] = true
		switch k {
		case "raddr":
			if !address(v, true) {
				return false
			}
		case "rport":
			if !number(v, 16, true) {
				return false
			}
		case "generation", "network-id", "network-cost":
			if !number(v, 32, true) {
				return false
			}
		case "ufrag":
			if !ufrag.MatchString(v) {
				return false
			}
		default:
			return false
		}
	}
	return seen["raddr"] == seen["rport"]
}

func Valid(raw, kind string) bool {
	if len(raw) == 0 || len(raw) > MaxBytes || kind != "offer" && kind != "answer" {
		return false
	}
	lines := strings.Split(strings.TrimSuffix(strings.ReplaceAll(raw, "\r\n", "\n"), "\n"), "\n")
	if lines[0] != "v=0" || len(lines) > 96 {
		return false
	}
	fields := map[string]bool{}
	num := 0
	for _, s := range lines[1:] {
		if len(s) > 600 {
			return false
		}
		key, _, _ := strings.Cut(s, ":")
		switch {
		case origin.MatchString(s):
			key = "origin"
		case s == "s=-" || s == "t=0 0":
		case connection.MatchString(s):
			key = "conn"
		case channel.MatchString(s):
			key = "media"
			if !number(strings.Split(s, " ")[1], 16, false) {
				return false
			}
		case fingerprint.MatchString(s), user.MatchString(s), pwd.MatchString(s), attribute.MatchString(s):
		case kind == "offer" && s == "a=setup:actpass", kind == "answer" && (s == "a=setup:active" || s == "a=setup:passive"):
		case strings.HasPrefix(s, "a=sctp-port:") && number(strings.TrimPrefix(s, "a=sctp-port:"), 16, false):
		case strings.HasPrefix(s, "a=max-message-size:") && number(strings.TrimPrefix(s, "a=max-message-size:"), 32, true):
		case fields["media"] && !fields["a=end-of-candidates"] && strings.HasPrefix(s, "a=candidate:") && candidate(s):
			num++
			continue
		default:
			return false
		}
		if fields[key] {
			return false
		}
		fields[key] = true
	}
	for _, k := range []string{"origin", "media", "s=-", "t=0 0", "a=fingerprint", "a=setup", "a=ice-ufrag", "a=ice-pwd", "a=sctp-port"} {
		if !fields[k] {
			return false
		}
	}
	return num > 0 && num <= MaxCandidates
}

// Fit prunes only complete local candidates before signing. Preserve the first
// candidate of each family/type/component, then Pion order. Never truncate a
// remote description or reconstruct a signed signal.
func Fit(raw, kind string) (string, bool) {
	if len(raw) <= MaxBytes && strings.Count(raw, "a=candidate:") <= MaxCandidates {
		return raw, Valid(raw, kind)
	}
	if len(raw) > 1<<20 {
		return "", false
	}
	lines := strings.Split(strings.TrimSuffix(strings.ReplaceAll(raw, "\r\n", "\n"), "\n"), "\n")
	keep := make([]bool, len(lines))
	first := map[string]bool{}
	used, count := 0, 0
	for i, s := range lines {
		if strings.HasPrefix(s, "a=candidate:") {
			if len(s) > 600 || !candidate(s) {
				return "", false
			}
			p := strings.Split(s, " ")
			key := p[1] + "/" + p[7]
			if strings.Contains(p[4], ":") {
				key += "/6"
			}
			if first[key] {
				continue
			}
			first[key] = true
			count++
		}
		keep[i] = true
		used += len(s) + 2
	}
	if used > MaxBytes {
		return "", false
	}
	for i, s := range lines {
		if !keep[i] && count < MaxCandidates && used+len(s)+2 <= MaxBytes {
			keep[i] = true
			count++
			used += len(s) + 2
		}
	}
	var b strings.Builder
	for i, s := range lines {
		if keep[i] {
			b.WriteString(s)
			b.WriteString("\r\n")
		}
	}
	out := b.String()
	return out, Valid(out, kind)
}
