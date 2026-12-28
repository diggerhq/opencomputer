package main

import (
	"context"
	"net/http"
	"testing"
)

// anthropic-key drops the caller's Accept-Encoding, so api.anthropic.com
// streams uncompressed and the proxy can read stream errors; the other
// profiles still pass it through.
func TestAcceptEncodingByProfile(t *testing.T) {
	got := make(chan string, 1)
	h := newHarness(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got <- r.Header.Get("Accept-Encoding")
	}), harnessOpts{})
	k := h.dialControl()
	for i, c := range []struct{ profile, want string }{
		{"anthropic-key", ""},
		{"claude-oauth", "gzip, deflate"},
		{"openrouter", "gzip, deflate"},
	} {
		caller := testCaller + string(rune('a'+i))
		key := "fp-" + c.profile
		k.send(map[string]any{"t": "bind", "caller": caller, "sessionKey": "s-" + c.profile, "profile": c.profile, "vars": map[string]string{"token": "tok"}, "key": key})
		k.waitFor(isBound(caller, key))
		req := h.messagesReq(context.Background())
		req.Header.Set("Accept-Encoding", "gzip, deflate")
		res, err := h.client(caller).Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != 200 {
			t.Fatalf("%s: status %d", c.profile, res.StatusCode)
		}
		if ae := <-got; ae != c.want {
			t.Fatalf("%s: upstream Accept-Encoding %q, want %q", c.profile, ae, c.want)
		}
	}
}
