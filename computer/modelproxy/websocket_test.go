package main

import (
	"bufio"
	"context"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// wsPeer is one end of a WebSocket in a test: the client's frames are
// masked, the upstream's are not.
type wsPeer struct {
	t    testing.TB
	r    *bufio.Reader
	w    io.Writer
	c    io.Closer
	mask []byte
}

func (p *wsPeer) send(msg string) {
	p.t.Helper()
	if _, err := p.w.Write(wsFrame(1, true, []byte(msg), p.mask)); err != nil {
		p.t.Fatal(err)
	}
}

// recv is the next data message, its fragments joined, control frames skipped.
func (p *wsPeer) recv() string {
	p.t.Helper()
	var msg []byte
	for {
		op, fin, b, err := readWSFrame(p.r)
		if err != nil {
			p.t.Fatalf("recv: %v", err)
		}
		if op >= 8 {
			continue
		}
		msg = append(msg, b...)
		if fin {
			return string(msg)
		}
	}
}

// closed: the peer's connection ends within 3 s.
func (p *wsPeer) closed() {
	p.t.Helper()
	done := make(chan error, 1)
	go func() {
		for {
			if _, _, _, err := readWSFrame(p.r); err != nil {
				done <- err
				return
			}
		}
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		p.t.Fatal("connection not closed")
	}
}

// wsUpstream is a fake upstream: a handshake gets status (101: switched,
// the connection handed to the test on conns), its headers on reqs.
func wsUpstream(t testing.TB, status int, hdr http.Header, body string, reqs chan<- *http.Request, conns chan<- *wsPeer) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if reqs != nil {
			reqs <- r.Clone(context.Background())
		}
		if status != http.StatusSwitchingProtocols {
			for k, v := range hdr {
				w.Header()[k] = v
			}
			w.WriteHeader(status)
			io.WriteString(w, body)
			return
		}
		c, brw, err := http.NewResponseController(w).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		brw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n" +
			"X-Quota-Used: 12\r\n\r\n")
		brw.Flush()
		conns <- &wsPeer{t: t, r: brw.Reader, w: c, c: c}
	})
}

// wsHandshake is a client's handshake on the alt profile's WS route.
func (h *harness) wsHandshake() *http.Request {
	req, _ := http.NewRequest(http.MethodGet, h.apiURL+"/v1/responses", nil)
	for k, v := range map[string]string{
		"Connection": "Upgrade", "Upgrade": "websocket", "Sec-Websocket-Version": "13",
		"Sec-Websocket-Key": wsNonce, "Sec-Websocket-Extensions": "permessage-deflate; client_max_window_bits",
		"Authorization": placeholderAuth, "X-Proto": "ws=1", "Originator": "its-own",
		"User-Agent": "test-client/1.0", "X-Turn-Metadata": `{"turn":1}`,
	} {
		req.Header.Set(k, v)
	}
	return req
}

// openWS opens the client's end, failing unless it switched.
func (h *harness) openWS(caller string) *wsPeer {
	h.t.Helper()
	res, err := h.client(caller).Do(h.wsHandshake())
	if err != nil {
		h.t.Fatal(err)
	}
	if res.StatusCode != http.StatusSwitchingProtocols {
		b, _ := io.ReadAll(res.Body)
		h.t.Fatalf("handshake: %d %s", res.StatusCode, b)
	}
	rwc := res.Body.(io.ReadWriteCloser)
	h.t.Cleanup(func() { rwc.Close() })
	return &wsPeer{t: h.t, r: bufio.NewReader(rwc), w: rwc, c: rwc, mask: []byte{7, 1, 9, 3}}
}

// The tunnel: the handshake reaches the upstream with the binding's
// variables and no compression offer; frames pass both ways unchanged (fragments and
// pings included); each response is its own model.request (ttfb, first
// output, tier, prewarm), the connection one more when it ends.
func TestWSTunnel(t *testing.T) {
	reqs, conns := make(chan *http.Request, 1), make(chan *wsPeer, 1)
	h := newHarness(t, recordingUpstream(new(atomic.Int64), nil), harnessOpts{alt: wsUpstream(t, 101, nil, "", reqs, conns)})
	k := h.dialControl()
	h.bindAltReady(k, altCaller, "s1", "tok", "fpC", altAccount)
	c := h.openWS(altCaller)
	up, r := <-conns, <-reqs
	if r.URL.Path != "/base/x/responses" || r.Header.Get("Authorization") != "Bearer tok" || r.Header.Get("X-Account") != altAccount ||
		r.Header.Get("Sec-Websocket-Extensions") != "" || r.Header.Get("X-Proto") != "ws=1" || r.Header.Get("Upgrade") != "websocket" ||
		r.Header.Get("Originator") != "fixed" || r.Header.Get("X-Turn-Metadata") == "" {
		t.Fatalf("handshake upstream: %s %v", r.URL.Path, r.Header)
	}

	warm := `{"type":"response.create","model":"m","generate":false,"input":[]}`
	c.send(warm)
	if got := up.recv(); got != warm {
		t.Fatalf("upstream got %q", got)
	}
	for _, m := range []string{`{"type":"response.created","response":{"id":"r1"}}`, `{"type":"response.completed","response":{"id":"r1","service_tier":"default"}}`} {
		up.send(m)
		if got := c.recv(); got != m {
			t.Fatalf("client got %q", got)
		}
	}
	e := k.waitFor(isRoute("responses"))
	if d := evData(e); e["outcome"] != "completed" || d["transport"] != "websocket" || d["prewarm"] != true || d["service_tier"] != "default" ||
		d["ttfb_ms"] == nil || d["key"] != "fpC" || e["session_key"] != "s1" || e["profile"] != altProfile {
		t.Fatalf("prewarm event %v", e)
	}

	// The next request in fragments, a ping between them.
	c.w.Write(wsFrame(1, false, []byte(`{"type":"response.cre`), c.mask))
	c.w.Write(wsFrame(9, true, []byte("p"), c.mask))
	c.w.Write(wsFrame(0, true, []byte(`ate","previous_response_id":"r1","input":[{"type":"message"}]}`), c.mask))
	if got := up.recv(); !strings.HasPrefix(got, `{"type":"response.create","previous_response_id":"r1"`) {
		t.Fatalf("upstream got %q", got)
	}
	big := strings.Repeat("z", 10000)
	for _, m := range []string{
		`{"type":"response.created","response":{"id":"r2","service_tier":"auto"}}`,
		`{"type":"response.output_item.added","item":{"type":"message"}}`,
		`{"type":"response.output_text.delta","delta":"` + big + `"}`,
		`{"type":"response.completed","response":{"id":"r2","output":[{"text":"` + big + `"}],"service_tier":"priority"}}`,
	} {
		up.send(m)
		if got := c.recv(); got != m {
			t.Fatalf("client got %.60q", got)
		}
	}
	e = k.waitFor(isRoute("responses"))
	if d := evData(e); e["outcome"] != "completed" || d["prewarm"] != nil || d["service_tier"] != "priority" || d["first_output_ms"] == nil {
		t.Fatalf("event %v", e)
	}

	c.c.Close()
	e = k.waitFor(isRoute("responses_ws"))
	if d := evData(e); e["outcome"] != "completed" || d["status"] != float64(101) || d["responses"] != float64(2) || d["transport"] != "websocket" || d["closed"] != nil {
		t.Fatalf("connection event %v", e)
	}
	up.closed()
}

// A rebind applies at once; the response in flight on a tunnel ends, then
// the proxy closes the tunnel (it carried the old variables).
func TestWSRebindClosesBetweenResponses(t *testing.T) {
	conns := make(chan *wsPeer, 1)
	h := newHarness(t, recordingUpstream(new(atomic.Int64), nil), harnessOpts{alt: wsUpstream(t, 101, nil, "", nil, conns)})
	k := h.dialControl()
	h.bindAltReady(k, altCaller, "s1", "tok", "fpC", altAccount)
	c := h.openWS(altCaller)
	up := <-conns
	c.send(`{"type":"response.create","input":[]}`)
	up.recv()
	up.send(`{"type":"response.created"}`)
	c.recv()

	h.bindAltReady(k, altCaller, "s1", "tok2", "fp2", altAccount)
	up.send(`{"type":"response.completed","response":{}}`)
	c.recv()
	c.closed()
	if e := k.waitFor(isRoute("responses_ws")); evData(e)["closed"] != "rebind" {
		t.Fatalf("connection event %v", e)
	}
}

// A rename (a release, then a bind under another sessionKey: computer/src/host/model-access.ts
// `rename`) is to a tunnel what a rebind is: the response in flight ends on
// the handshake's token, nothing starts on the tunnel between the two frames
// or after them, and the proxy closes it; the next tunnel opens on the new
// name's token.
func TestWSRenameClosesBetweenResponses(t *testing.T) {
	reqs, conns := make(chan *http.Request, 2), make(chan *wsPeer, 2)
	h := newHarness(t, recordingUpstream(new(atomic.Int64), nil), harnessOpts{alt: wsUpstream(t, 101, nil, "", reqs, conns)})
	k := h.dialControl()
	h.bindAltReady(k, altCaller, "C1:1.1", "tokA", "fpA", altAccount)
	k.send(map[string]any{"t": "synced"})
	c := h.openWS(altCaller)
	up := <-conns
	if r := <-reqs; r.Header.Get("Authorization") != "Bearer tokA" {
		t.Fatalf("handshake upstream: %v", r.Header)
	}
	c.send(`{"type":"response.create","input":[]}`)
	up.recv()
	up.send(`{"type":"response.created"}`)
	c.recv()

	k.send(map[string]any{"t": "release", "caller": altCaller})
	k.waitFor(func(m map[string]any) bool { return isEvent("model.binding")(m) && evData(m)["action"] == "release" })
	// Released and not yet bound: the response in flight still passes.
	up.send(`{"type":"response.output_text.delta","delta":"x"}`)
	c.recv()
	h.bindAltReady(k, altCaller, "cs_1", "tokB", "fpB", altAccount)
	up.send(`{"type":"response.completed","response":{}}`)
	c.recv()
	c.closed()
	if e := k.waitFor(isRoute("responses")); e["session_key"] != "C1:1.1" || evData(e)["key"] != "fpA" {
		t.Fatalf("the response in flight is reported as %v", e)
	}
	if e := k.waitFor(isRoute("responses_ws")); evData(e)["closed"] != "rebind" {
		t.Fatalf("connection event %v", e)
	}

	h.openWS(altCaller)
	<-conns
	if r := <-reqs; r.Header.Get("Authorization") != "Bearer tokB" {
		t.Fatalf("the next tunnel's handshake upstream: %v", r.Header)
	}
}

// An `error` event is an HTTP error's WebSocket form: its status and
// headers are reported to the binder, and it ends the response in flight.
func TestWSErrorEvent(t *testing.T) {
	conns := make(chan *wsPeer, 1)
	h := newHarness(t, recordingUpstream(new(atomic.Int64), nil), harnessOpts{alt: wsUpstream(t, 101, nil, "", nil, conns)})
	k := h.dialControl()
	h.bindAltReady(k, altCaller, "s1", "tok", "fpC", altAccount)
	c := h.openWS(altCaller)
	up := <-conns
	if m := k.waitFor(isT("observed")); m["status"] != float64(101) || m["headers"].(map[string]any)["x-quota-used"] != "12" {
		t.Fatalf("observed %v", m)
	}
	c.send(`{"type":"response.create","input":[]}`)
	up.recv()
	up.send(`{"type":"error","status":429,"error":{"type":"quota","message":"limit","resets_at":1792513800},"headers":{"x-quota-used":100,"x-other":"no"}}`)
	c.recv()
	if e := k.waitFor(isRoute("responses")); e["outcome"] != "failed" || e["error_type"] != "provider_rate_limited" || evData(e)["status"] != float64(429) {
		t.Fatalf("event %v", e)
	}
	m := k.waitFor(isT("observed"))
	if hd, _ := m["headers"].(map[string]any); m["status"] != float64(429) || len(hd) != 1 || hd["x-quota-used"] != "100" ||
		!strings.Contains(m["body"].(string), `"resets_at":1792513800`) {
		t.Fatalf("observed %v", m)
	}
}

func keySlots(h *harness) int {
	c := h.srv.profiles.get(altProfile).perKey
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.n[altAccount]
}

// A response.create on a tunnel whose lease is no longer current is never
// sent: the tunnel closes instead, whatever is still in flight on it.
func TestWSNoCreateOnStaleTunnel(t *testing.T) {
	conns := make(chan *wsPeer, 1)
	h := newHarness(t, recordingUpstream(new(atomic.Int64), nil), harnessOpts{alt: wsUpstream(t, 101, nil, "", nil, conns)})
	k := h.dialControl()
	h.bindAltReady(k, altCaller, "s1", "tok", "fpC", altAccount)
	c := h.openWS(altCaller)
	up := <-conns
	c.send(`{"type":"response.create","model":"m","input":[]}`)
	up.recv()
	h.bindAltReady(k, altCaller, "s1", "tok2", "fpD", altAccount)

	c.w.Write(wsFrame(1, true, []byte(`{"type":"response.create","model":"m","input":["second"]}`), c.mask))
	c.closed()
	if _, _, b, err := readWSFrame(up.r); err == nil {
		t.Fatalf("the upstream got %q on the old credential", b)
	}
	e := k.waitFor(isRoute("responses_ws"))
	if d := evData(e); d["closed"] != "rebind" || d["responses"] != float64(1) || keySlots(h) != 0 {
		t.Fatalf("event %v, key slots %d", e, keySlots(h))
	}
}
