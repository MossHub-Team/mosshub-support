package control

// Envelope uses the existing account's proof over the entire request body.
type Envelope struct {
	Action  string  `json:"action"`
	Network Request `json:"network"`
}

func Wrap(r Request) Envelope { return Envelope{"mossnet", r} }
func Status(status int, code string, r Request) error {
	switch {
	case status == 401 || status == 403:
		return ErrDenied
	case status == 429:
		return ErrBusy
	case status == 409 && code == "attempt_retired":
		return ErrRetired
	case status == 409 && code == "peer_offline":
		return ErrOffline
	case status == 409:
		return ErrConflict
	case r.Action == "register" && (status == 404 || status == 400 && code == "invalid_request"):
		return ErrUnsupported
	case status == 400:
		return ErrInvalid
	default:
		return ErrUnavailable
	}
}
