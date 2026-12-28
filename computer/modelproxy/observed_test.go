package main

import (
	"context"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

// scripted answers each request with the next status (the last one again),
// alt's quota headers, one header no profile reports, and a JSON body.
func scripted(statuses ...int) http.Handler {
	var n atomic.Int64
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		i := min(int(n.Add(1))-1, len(statuses)-1)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Quota-Used", "97")
		w.Header().Set("Retry-After", "30")
		w.Header().Set("X-Other", "no")
		w.WriteHeader(statuses[i])
		io.WriteString(w, `{"error":{"type":"quota","message":"spent"}}`)
	})
}

func doReq(t *testing.T, h *harness, caller string, req *http.Request) int {
	t.Helper()
	res, err := h.client(caller).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	io.Copy(io.Discard, res.Body)
	res.Body.Close()
	return res.StatusCode
}

// The binder hears what the upstream answered: the status, only the headers
// the profile's `report` names, and the start of an error's body; the client
// gets the response unchanged.
func TestObserved(t *testing.T) {
	h := newHarness(t, scripted(429), harnessOpts{alt: scripted(200, 429, 401, 401, 200)})
	k := h.dialControl()
	h.bindAltReady(k, altCaller, "s1", "tok", "fpC", altAccount)
	h.bindReady(k, testCaller, "s2", "tok", "fpA")

	for i, want := range []struct {
		status int
		body   string
	}{{200, ""}, {429, `{"error":{"type":"quota","message":"spent"}}`}, {401, `{"error":{"type":"quota","message":"spent"}}`}, {401, `{"error":{"type":"quota","message":"spent"}}`}, {200, ""}} {
		if st := doReq(t, h, altCaller, h.responsesReq(context.Background())); st != want.status {
			t.Fatalf("%d: status %d", i, st)
		}
		m := k.waitFor(isT("observed"))
		hd, _ := m["headers"].(map[string]any)
		if m["status"] != float64(want.status) || m["profile"] != altProfile || m["key"] != "fpC" || m["caller"] != altCaller || m["sessionKey"] != "s1" ||
			len(hd) != 2 || hd["x-quota-used"] != "97" || hd["retry-after"] != "30" || m["error"] != nil {
			t.Fatalf("%d: observed %v", i, m)
		}
		if body, _ := m["body"].(string); body != want.body {
			t.Fatalf("%d: body %q", i, body)
		}
		if strings.Contains(toJSON(m), "tok") || strings.Contains(toJSON(m), altAccount) {
			t.Fatalf("a variable in observed: %v", m)
		}
	}

	// The shipped profile reports the headers its `report` names, no other.
	if st := doReq(t, h, testCaller, h.messagesReq(context.Background())); st != 429 {
		t.Fatalf("status %d", st)
	}
	if m := k.waitFor(isT("observed")); m["status"] != float64(429) || m["profile"] != mainProfile || toJSON(m["headers"]) != `{"retry-after":"30"}` || m["body"] == nil {
		t.Fatalf("observed %v", m)
	}
}

type sink struct {
	mu   sync.Mutex
	msgs []observedMsg
}

func (s *sink) send(v any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if m, ok := v.(observedMsg); ok {
		s.msgs = append(s.msgs, m)
	}
}

type slowBody struct {
	chunks chan []byte
	closed chan struct{}
	once   sync.Once
}

func (b *slowBody) Read(p []byte) (int, error) {
	select {
	case c, ok := <-b.chunks:
		if !ok {
			return 0, io.EOF
		}
		return copy(p, c), nil
	case <-b.closed:
		return 0, io.ErrClosedPipe
	}
}

func (b *slowBody) Close() error { b.once.Do(func() { close(b.closed) }); return nil }
