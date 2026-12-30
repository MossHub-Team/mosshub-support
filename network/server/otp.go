package main

import (
	"encoding/json"
	"strings"
)

func passwordAndOTP(amr json.RawMessage) bool {
	var methods []string
	if json.Unmarshal(amr, &methods) != nil {
		return false
	}
	var password, otp bool
	for _, method := range methods {
		switch strings.ToLower(method) {
		case "pwd", "password":
			password = true
		case "otp", "totp":
			otp = true
		}
	}
	return password && otp
}
