package main

import (
	"context"
	"io"
	"net/http"
	"sync/atomic"
	"testing"
)

type seen struct {
	header http.Header
	host   string
	uri    string
	tls    bool
	body   string
}

func recordingUpstream(hits *atomic.Int64, got chan<- seen) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		b, _ := io.ReadAll(r.Body)
		select {
		case got <- seen{header: r.Header.Clone(), host: r.Host, uri: r.RequestURI, tls: r.TLS != nil, body: string(b)}:
		default:
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Request-Id", "req_1")
		w.Write([]byte(`{"ok":true}`))
	})
}

func TestDenials(t *testing.T) {
	var hits atomic.Int64
	h := newHarness(t, recordingUpstream(&hits, make(chan seen, 1)), harnessOpts{})
	k := h.dialControl()
	h.bindReady(k, testCaller, "s1", "tok", "fp1")
	c := h.client(testCaller)

	cases := []struct {
		name    string
		mutate  func(*http.Request)
		status  int
		errType string
		reason  string
	}{
		{"models not allowlisted", func(r *http.Request) {
			r.Method = http.MethodGet
			r.URL.Path = "/v1/models"
			r.Body = nil
			r.ContentLength = 0
		}, 404, "not_found_error", "route"},
		{"bootstrap not allowlisted", func(r *http.Request) {
			r.Method = http.MethodGet
			r.URL.Path = "/api/claude_cli/bootstrap"
			r.ContentLength = 0
			r.Body = nil
		}, 404, "not_found_error", "route"},
		{"GET messages", func(r *http.Request) { r.Method = http.MethodGet; r.Body = nil; r.ContentLength = 0 }, 404, "not_found_error", "route"},
		{"path trick", func(r *http.Request) { r.URL.Path = "/v1/messages/../models" }, 404, "not_found_error", "route"},
		{"curl user-agent", func(r *http.Request) { r.Header.Set("User-Agent", "curl/8") }, 403, "permission_error", "require"},
		{"no x-app", func(r *http.Request) { r.Header.Del("X-App") }, 403, "permission_error", "require"},
		{"no oauth beta", func(r *http.Request) { r.Header.Set("Anthropic-Beta", "claude-code-20250219") }, 403, "permission_error", "require"},
		{"count_tokens shape", func(r *http.Request) { r.URL.Path = "/v1/messages/count_tokens"; r.Header.Del("X-App") }, 403, "permission_error", "require"},
		{"other bearer", func(r *http.Request) { r.Header.Set("Authorization", "Bearer its-own") }, 401, "authentication_error", "credentials"},
		{"other x-api-key", func(r *http.Request) { r.Header.Set("X-Api-Key", "its-own") }, 401, "authentication_error", "credentials"},
		{"two bearers", func(r *http.Request) { r.Header.Add("Authorization", placeholderAuth) }, 401, "authentication_error", "credentials"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := h.messagesReq(context.Background())
			tc.mutate(req)
			res, err := c.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			if res.StatusCode != tc.status {
				t.Fatalf("status %d, want %d", res.StatusCode, tc.status)
			}
			if e := decodeAPIError(t, res); e.Error.Type != tc.errType {
				t.Fatalf("error type %q", e.Error.Type)
			}
			ev := k.waitFor(isEvent("model.denied"))
			if ev["data"].(map[string]any)["reason"] != tc.reason || ev["outcome"] != "failed" {
				t.Fatalf("event %v", ev)
			}
		})
	}
	if n := hits.Load(); n != 0 {
		t.Fatalf("upstream contacted %d times", n)
	}

	// A caller that is no runner: 401 at once, upstream untouched.
	res, err := h.client("").Do(h.messagesReq(context.Background()))
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != 401 || decodeAPIError(t, res).Error.Type != "authentication_error" || hits.Load() != 0 {
		t.Fatalf("no-caller status %d", res.StatusCode)
	}
	res.Body.Close()
}

// A required header the caller's Connection header would strip on the way
// does not pass `require`.
func TestRequireNotHopByHop(t *testing.T) {
	var hits atomic.Int64
	h := newHarness(t, recordingUpstream(&hits, nil), harnessOpts{})
	k := h.dialControl()
	h.bindReady(k, testCaller, "s1", "tok", "fp1")
	req := h.messagesReq(context.Background())
	req.Header.Set("Connection", "keep-alive, x-app")
	if st := doReq(t, h, testCaller, req); st != 403 || hits.Load() != 0 {
		t.Fatalf("%d, upstream hits %d", st, hits.Load())
	}
}
