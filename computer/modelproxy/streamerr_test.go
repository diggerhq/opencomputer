package main

import (
	"context"
	"io"
	"net/http"
	"testing"
)

// sseUpstream answers 200 with an event stream of body.
func sseUpstream(body string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(200)
		io.WriteString(w, body)
	})
}

const (
	msgStart = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"m1\"}}\n\n"
	msgStop  = "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
)

// TestStreamErrors: an error the upstream sends after its 200 makes the
// request failed, classed by the error's type; the model's own text that
// looks like one does not; a client that hangs up on the error did not cancel.
func TestStreamErrors(t *testing.T) {
	for _, tc := range []struct {
		name, body, outcome, errType, class string
		hangUp                              bool
	}{
		{"finished", msgStart + msgStop, "completed", "", "", false},
		{"overloaded", msgStart + "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n\n", "failed", "provider_error", "overloaded", false},
		{"rate limited", msgStart + "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"rate_limit_error\",\"message\":\"x\"}}\n\n", "failed", "provider_rate_limited", "rate_limited", false},
		{"other", msgStart + "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"api_error\",\"message\":\"x\"}}\n\n", "failed", "provider_error", "other", false},
		{"hung up on the error", msgStart + "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\"}}\n\n", "failed", "provider_error", "overloaded", true},
		{"model text", msgStart + "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"{\\\"type\\\":\\\"error\\\",\\\"rate_limit_error\\\"}\"}}\n\n" + msgStop, "completed", "", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t, sseUpstream(tc.body), harnessOpts{})
			k := h.dialControl()
			h.bindReady(k, testCaller, "s1", "tok", "fp")
			res, err := h.client(testCaller).Do(h.messagesReq(context.Background()))
			if err != nil {
				t.Fatal(err)
			}
			if tc.hangUp {
				buf := make([]byte, len(tc.body))
				io.ReadFull(res.Body, buf)
			} else {
				io.Copy(io.Discard, res.Body)
			}
			res.Body.Close()
			e := k.waitFor(isEvent("model.request"))
			et, _ := e["error_type"].(string)
			class, _ := evData(e)["stream_error"].(string)
			if e["outcome"] != tc.outcome || et != tc.errType || class != tc.class {
				t.Fatalf("event %v", e)
			}
		})
	}
}

// TestResponsesStreamFailed: response.failed on a responses route is failed.
func TestResponsesStreamFailed(t *testing.T) {
	body := "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"r1\"}}\n\n" +
		"event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"id\":\"r1\",\"error\":{\"code\":\"server_error\",\"message\":\"x\"}}}\n\n"
	h := newHarness(t, http.NotFoundHandler(), harnessOpts{alt: sseUpstream(body)})
	k := h.dialControl()
	h.bindAltReady(k, altCaller, "s1", "tok", "fpC", altAccount)
	res, err := h.client(altCaller).Do(h.responsesReq(context.Background()))
	if err != nil {
		t.Fatal(err)
	}
	io.Copy(io.Discard, res.Body)
	res.Body.Close()
	e := k.waitFor(isRoute("responses"))
	if e["outcome"] != "failed" || e["error_type"] != "provider_error" || evData(e)["stream_error"] != "other" {
		t.Fatalf("event %v", e)
	}
}

// TestStreamErrorSplit: the class is settled from the whole error event, however
// the stream is cut: the event in its own read, or split at every byte.
func TestStreamErrorSplit(t *testing.T) {
	for _, tc := range []struct{ name, event, class string }{
		{"overloaded", "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n\n", streamOverloaded},
		{"rate limited", "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"rate_limit_error\",\"message\":\"x\"}}\n\n", streamRateLimited},
		{"spaced JSON", "event: error\ndata: {\"type\": \"error\", \"error\": {\"type\": \"overloaded_error\", \"message\": \"Overloaded\"}}\n\n", streamOverloaded},
		{"spaced, no event line", "data: {\"type\": \"error\", \"error\": {\"type\": \"rate_limit_error\"}}\n\n", streamRateLimited},
		{"compact, no event line", "data: {\"type\":\"error\",\"error\":{\"type\":\"api_error\"}}\n\n", streamOther},
		{"response.failed", "event: response.failed\ndata: {\"type\": \"response.failed\", \"response\": {\"error\": {\"code\": \"rate_limit_exceeded\"}}}\n\n", streamRateLimited},
	} {
		for _, prefix := range []string{"", msgStart} {
			stream := prefix + tc.event
			for cut := 0; cut <= len(stream); cut++ {
				b := watchStream(&reqState{}, io.NopCloser(nil), false).(*responsesBody)
				for _, part := range []string{stream[:cut], stream[cut:]} {
					if part != "" {
						b.see([]byte(part))
					}
				}
				if got := b.st.resp.streamError(); got != tc.class {
					t.Fatalf("%s, prefix %d, cut %d: class %q", tc.name, len(prefix), cut, got)
				}
			}
			// the event in its own read, after the reads before it
			b := watchStream(&reqState{}, io.NopCloser(nil), false).(*responsesBody)
			if prefix != "" {
				b.see([]byte(prefix))
			}
			b.see([]byte(tc.event))
			if got := b.st.resp.streamError(); got != tc.class {
				t.Fatalf("%s in its own read: class %q", tc.name, got)
			}
		}
	}
}

// TestStreamNotWatched: a compressed stream is not read, and says so.
func TestStreamNotWatched(t *testing.T) {
	for _, enc := range []string{"", "gzip"} {
		h := newHarness(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			if enc != "" {
				w.Header().Set("Content-Encoding", enc)
			}
			w.WriteHeader(200)
			io.WriteString(w, msgStart+msgStop)
		}), harnessOpts{})
		k := h.dialControl()
		h.bindReady(k, testCaller, "s1", "tok", "fp")
		res, err := h.client(testCaller).Do(h.messagesReq(context.Background()))
		if err != nil {
			t.Fatal(err)
		}
		io.Copy(io.Discard, res.Body)
		res.Body.Close()
		e := k.waitFor(isEvent("model.request"))
		if w, ok := evData(e)["stream_watched"].(bool); !ok || w != (enc == "") {
			t.Fatalf("encoding %q: event %v", enc, e)
		}
	}
}
