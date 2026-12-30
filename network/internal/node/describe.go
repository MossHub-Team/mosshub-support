package node

import (
	"errors"
	"time"
)

// Describe maps arbitrary network errors to the same closed vocabulary as
// connection failures. No raw error, user identifier or candidate is emitted.
func Describe(stage string, e error) Event {
	why, retry := category(e)
	leg, sub, kind := locate(e)
	if sub != "" {
		stage = sub
	}
	var failure *Failure
	if errors.As(e, &failure) {
		stage, kind, leg = failure.Stage, failure.PathKind, failure.Leg
	}
	outcome := "failed"
	if e == nil {
		outcome = "ok"
	}
	return Event{At: time.Now(), Leg: leg, Kind: kind, RetryClass: retry, Stage: stage, Outcome: outcome, Reason: why}
}
