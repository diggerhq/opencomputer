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

// A refusal for credits (a 402, OpenRouter's 403 "Key limit exceeded") is
// `refusal: credits` on model.request; any other 403 has none, so an alert on
// refused keys does not fire for an organization out of credits.
func TestCreditRefusal(t *testing.T) {
	bodies := []struct {
		status int
		body   string
		credit bool
	}{
		{403, `{"type":"error","error":{"type":"permission_error","message":"Key limit exceeded (total limit). Manage it using https://openrouter.ai/settings/keys"}}`, true},
		{403, `{"error":{"message":"Key limit exceeded (total limit). Manage it using https://openrouter.ai/settings/keys","code":403}}`, true},
		{402, `{"error":{"message":"This request requires more credits","code":402}}`, true},
		{403, `{"error":{"message":"Your input was flagged","code":403}}`, false},
		{401, `{"error":{"message":"User not found.","code":401}}`, false},
	}
	var n atomic.Int64
	up := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		b := bodies[int(n.Add(1))-1]
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(b.status)
		io.WriteString(w, b.body)
	})
	h := newHarness(t, up, harnessOpts{})
	k := h.dialControl()
	h.bindReady(k, testCaller, "s1", "tok", "fpA")
	for i, b := range bodies {
		if st := doReq(t, h, testCaller, h.messagesReq(context.Background())); st != b.status {
			t.Fatalf("%d: status %d", i, st)
		}
		d := evData(k.waitFor(isEvent("model.request")))
		if got := d["refusal"] == "credits"; got != b.credit || d["status"] != float64(b.status) {
			t.Fatalf("%d: %v", i, d)
		}
	}
}

func TestCreditRefusalClass(t *testing.T) {
	for _, c := range []struct {
		status int
		head   string
		want   bool
	}{
		{402, "", true},
		{403, `{"error":{"message":"KEY LIMIT EXCEEDED"}}`, true},
		{403, `{"error":{"message":"Forbidden"}}`, false},
		{401, `Key limit exceeded`, false},
		{429, `Key limit exceeded`, false},
	} {
		if got := creditRefusal(c.status, []byte(c.head)); got != c.want {
			t.Errorf("%d %q: %v", c.status, c.head, got)
		}
	}
}

// A 429's model.request says which limit it is, from its headers alone; a
// 200's says nothing of limits (work 216).
func TestRateLimitFacts(t *testing.T) {
	var n atomic.Int64
	up := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Retry-After", "7")
		w.Header().Set("X-Should-Retry", "true")
		w.Header().Set("Anthropic-Ratelimit-Unified-Status", "Allowed_Warning")
		w.Header().Set("Anthropic-Ratelimit-Unified-Representative-Claim", "five_hour")
		if n.Add(1) == 1 {
			w.WriteHeader(http.StatusTooManyRequests)
		}
		io.WriteString(w, `{}`)
	})
	h := newHarness(t, up, harnessOpts{})
	k := h.dialControl()
	h.bindReady(k, testCaller, "s1", "tok", "fpA")

	if st := doReq(t, h, testCaller, h.messagesReq(context.Background())); st != 429 {
		t.Fatalf("status %d", st)
	}
	e := k.waitFor(isRoute("messages"))
	d := evData(e)
	if e["error_type"] != "provider_rate_limited" || d["retry_after_s"] != float64(7) || d["should_retry"] != true ||
		d["limit_status"] != "allowed_warning" || d["limit_claim"] != "five_hour" {
		t.Fatalf("429 event %v", e)
	}
	if st := doReq(t, h, testCaller, h.messagesReq(context.Background())); st != 200 {
		t.Fatalf("status %d", st)
	}
	d = evData(k.waitFor(isRoute("messages")))
	for _, f := range []string{"retry_after_s", "should_retry", "limit_status", "limit_claim"} {
		if _, ok := d[f]; ok {
			t.Fatalf("200 event has %s: %v", f, d)
		}
	}
}

// A limit header that does not read as a name is recorded as `other`.
func TestLimitName(t *testing.T) {
	for in, want := range map[string]string{
		"":                       "",
		" five_hour ":            "five_hour",
		"Seven_Day_Opus":         "seven_day_opus",
		"rejected":               "rejected",
		"five hour":              "other",
		"x-y":                    "other",
		"limit: you@example.com": "other",
		strings.Repeat("a", 33):  "other",
	} {
		if got := limitName(in); got != want {
			t.Errorf("limitName(%q) = %q, want %q", in, got, want)
		}
	}
}
