package main

import (
	"context"
	"io"
	"net/http"
	"sync"
	"testing"
	"time"
)

// gatedUpstream records each request's bearer and holds its response open
// until released.
type gatedUpstream struct {
	mu      sync.Mutex
	bearers []string
	started chan string
	release chan struct{}
}

func (g *gatedUpstream) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b := r.Header.Get("Authorization")
	g.mu.Lock()
	g.bearers = append(g.bearers, b)
	g.mu.Unlock()
	w.Header().Set("Content-Type", "text/event-stream")
	w.WriteHeader(200)
	w.(http.Flusher).Flush()
	g.started <- b
	<-g.release
	io.WriteString(w, "event: message_stop\ndata: {}\n\n")
}

// TestRebindUnderStream: a new token for a caller with a stream in flight
// applies at once. The stream ends on the token it started with; the next
// request uses the new one and is marked swapped. A refuse bind does the
// same: the stream ends, the next request is refused.
func TestRebindUnderStream(t *testing.T) {
	g := &gatedUpstream{started: make(chan string, 4), release: make(chan struct{})}
	h := newHarness(t, g, harnessOpts{})
	k := h.dialControl()
	h.bindReady(k, testCaller, "s1", "tokA", "fpA")
	c := h.client(testCaller)

	var wg sync.WaitGroup
	stream := func() {
		defer wg.Done()
		res, err := c.Do(h.messagesReq(context.Background()))
		if err != nil {
			t.Error(err)
			return
		}
		io.Copy(io.Discard, res.Body)
		res.Body.Close()
		if res.StatusCode != 200 {
			t.Errorf("stream: %d", res.StatusCode)
		}
	}
	wg.Add(1)
	go stream()
	if b := <-g.started; b != "Bearer tokA" {
		t.Fatalf("first stream %q", b)
	}
	k.bind(testCaller, "s1", "tokB", "fpB")
	if m := k.waitFor(isT("bound")); m["key"] != "fpB" || m["sessionKey"] != "s1" {
		t.Fatalf("bound %v", m)
	}
	if ev := k.waitFor(isEvent("model.binding")); evData(ev)["action"] != "swap" || evData(ev)["key"] != "fpB" {
		t.Fatalf("binding event %v", ev)
	}

	wg.Add(1)
	go stream() // starts while the first is in flight: tokB already
	if b := <-g.started; b != "Bearer tokB" {
		t.Fatalf("concurrent stream %q, want the new token", b)
	}
	k.send(map[string]any{"t": "bind", "caller": testCaller, "sessionKey": "s1", "mode": "refuse", "reason": "paused"})
	k.waitFor(func(m map[string]any) bool { return m["t"] == "bound" && m["key"] == nil })
	res, err := c.Do(h.messagesReq(context.Background()))
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("after a refuse bind under live streams: %d", res.StatusCode)
	}
	close(g.release)
	wg.Wait() // both streams end 200
	ev := k.waitFor(func(m map[string]any) bool { return m["name"] == "model.request" && evData(m)["key"] == "fpB" })
	if evData(ev)["swapped"] != true {
		t.Fatalf("event %v", ev)
	}
}

// TestRenameUnderStream: a caller is given another sessionKey by a release and
// a bind on the control connection (computer/src/host/model-access.ts
// `rename`). A stream in flight ends on the token it started with, a request
// between the two is held for the bind, and none is refused.
func TestRenameUnderStream(t *testing.T) {
	g := &gatedUpstream{started: make(chan string, 4), release: make(chan struct{})}
	h := newHarness(t, g, harnessOpts{})
	k := h.dialControl()
	h.bindReady(k, testCaller, "C1:1.1", "tokA", "fpA")
	k.send(map[string]any{"t": "synced"})

	c := h.client(testCaller)
	var wg sync.WaitGroup
	stream := func() {
		defer wg.Done()
		res, err := c.Do(h.messagesReq(context.Background()))
		if err != nil {
			t.Error(err)
			return
		}
		io.Copy(io.Discard, res.Body)
		res.Body.Close()
		if res.StatusCode != 200 {
			t.Errorf("stream: %d", res.StatusCode)
		}
	}
	wg.Add(1)
	go stream()
	<-g.started

	k.send(map[string]any{"t": "release", "caller": testCaller})
	k.waitFor(func(m map[string]any) bool { return isEvent("model.binding")(m) && evData(m)["action"] == "release" })
	wg.Add(1)
	go stream()
	select {
	case b := <-g.started:
		t.Fatalf("a request between release and bind reached the upstream on %q", b)
	case <-time.After(100 * time.Millisecond):
	}
	k.bind(testCaller, "cs_1", "tokB", "fpB")
	if m := k.waitFor(isT("bound")); m["sessionKey"] != "cs_1" {
		t.Fatalf("bound %v", m)
	}
	if b := <-g.started; b != "Bearer tokB" {
		t.Fatalf("the held request went out on %q", b)
	}
	close(g.release)
	wg.Wait() // both end 200
}
