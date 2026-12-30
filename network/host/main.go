package main

import (
	"bufio"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
)

type Options struct {
	Directory                 string
	LoopbackOnly, DisableSTUN bool
	STUN                      []string
}
type message struct {
	ID     uint64
	Params json.RawMessage
}

func main() {
	root, err := os.UserConfigDir()
	if err != nil {
		return
	}
	h := &supportHost{owner: &Options{Directory: filepath.Join(root, "Support"), LoopbackOnly: os.Getenv("SUPPORT_LOOPBACK") == "1"}}
	defer h.close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 4096), 1024*1024)
	var mu sync.Mutex
	out := json.NewEncoder(os.Stdout)
	slots := make(chan struct{}, 64)
	for scanner.Scan() {
		var m message
		if json.Unmarshal(scanner.Bytes(), &m) != nil {
			return
		}
		slots <- struct{}{}
		go func() {
			defer func() { <-slots }()
			value := h.handle(ctx, m.Params)
			mu.Lock()
			defer mu.Unlock()
			if out.Encode(map[string]any{"id": m.ID, "reply": value}) != nil {
				cancel()
			}
		}()
	}
}
