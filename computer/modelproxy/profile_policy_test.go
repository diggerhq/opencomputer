package main

import (
	"context"
	"io"
	"strings"
	"sync/atomic"
	"testing"
)

// A profile with a base path, `to`, a second variable, `remove` and fixed
// headers: the request reaches its own upstream so shaped, the body and
// every other header untouched, and no other profile's upstream is contacted.
func TestAltRewrite(t *testing.T) {
	var mHits, aHits atomic.Int64
	got := make(chan seen, 1)
	h := newHarness(t, recordingUpstream(&mHits, make(chan seen, 1)), harnessOpts{alt: recordingUpstream(&aHits, got)})
	k := h.dialControl()
	b := h.bindAltReady(k, altCaller, "s1", "secret-token", "fpC", altAccount)
	if b["caller"] != altCaller || b["sessionKey"] != "s1" || b["key"] != "fpC" || b["profile"] != nil || b["vars"] != nil {
		t.Fatalf("bound %v", b)
	}

	req := h.responsesReq(context.Background())
	for _, kv := range [][2]string{
		{"X-Forwarded-For", "10.0.0.9"}, {"X-Forwarded-Host", "evil"}, {"X-Forwarded-Port", "8080"},
		{"X-Forwarded-Client-Cert", "x"}, {"Forwarded", "for=10.0.0.9"}, {"X-Real-Ip", "10.0.0.9"}, {"Cookie", "a=b"},
		{"X-Private-Session", "s1"}, {"X-Api-Key", testPlaceholder}, {"X-Account", "someone-else"}, {"Originator", "its-own"},
		{"X-Turn-Metadata", `{"turn":1}`},
	} {
		req.Header.Set(kv[0], kv[1])
	}
	res, err := h.client(altCaller).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("status %d", res.StatusCode)
	}
	s := <-got
	if s.uri != "/base/x/responses" || !s.tls || s.host != h.alt.Listener.Addr().String() {
		t.Fatalf("upstream saw uri=%q host=%q tls=%v", s.uri, s.host, s.tls)
	}
	want := map[string]string{
		"Authorization": "Bearer secret-token", "X-Account": altAccount, "Originator": "fixed",
		"User-Agent": "test-client/1.0", "Accept": "text/event-stream", "Session-Id": "sess-1", "X-Turn-Metadata": `{"turn":1}`,
	}
	for k, v := range want {
		if got := s.header.Values(k); len(got) != 1 || got[0] != v {
			t.Errorf("%s = %q, want %q", k, got, v)
		}
	}
	for name := range s.header {
		if strings.HasPrefix(name, "X-Forwarded-") || strings.HasPrefix(name, "X-Private-") {
			t.Errorf("%s leaked upstream", name)
		}
	}
	for _, name := range []string{"Forwarded", "X-Real-Ip", "Cookie", "X-Api-Key"} {
		if v := s.header.Values(name); len(v) != 0 {
			t.Errorf("%s leaked upstream: %q", name, v)
		}
	}
	if s.body != `{"model":"m","stream":true,"input":[]}` {
		t.Fatalf("body %q", s.body)
	}
	if mHits.Load() != 0 {
		t.Fatalf("another profile's upstream contacted %d times", mHits.Load())
	}
	e := k.waitFor(isEvent("model.request"))
	d := evData(e)
	if e["profile"] != altProfile || d["route"] != "responses" || d["status"] != float64(200) || d["key"] != "fpC" {
		t.Fatalf("event %v", e)
	}
	if strings.Contains(toJSON(e), "secret-token") || strings.Contains(toJSON(e), altAccount) {
		t.Fatalf("a variable in an event: %v", e)
	}
}
