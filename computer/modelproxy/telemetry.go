// Per-request measurements and the events they become. README.md lists every
// event with its fields; testdata/control/event-*.json has one of each:
//   - model.request: once per request that reached the upstream, after it ends;
//   - model.held: a request that waited for its caller's bind (served, or
//     503/401 at the cap);
//   - model.denied: a request the proxy refused (refuse.go), with its reason:
//     credentials | unknown_caller | caller_cap | unbound | refused | route |
//     websocket | require | concurrency_cap | upstream_busy. At most one per
//     caller and reason in refusalEvery, with how many it stands for.
//
// Every one carries `profile`: the name of the binding's profile, or none
// before the binding is known.
//
// Envelope enums: outcome completed | failed | cancelled | timed_out;
// error_type provider_error | provider_rate_limited | timeout | socket |
// websocket | concurrency.
//
// Proxy overhead is time inside the proxy only: lease → upstream request
// headers written, minus waiting for an upstream connection (reported apart
// as `conn_wait_ms`, with `conn_reused`); plus upstream first response byte
// → first flush to the client.
//
// A request on a `responses` route also reports `first_output_ms` (headers
// written → its first output item) and the `service_tier` it was served on,
// from its stream (responses.go); `ttfb_ms` ends at `response.created`,
// before the model produced anything.
//
// A 429 also reports which limit it says it is, from its headers
// (limitFactsOf): `retry_after_s`, `should_retry` (x-should-retry),
// `limit_status` (anthropic-ratelimit-unified-status: allowed |
// allowed_warning | rejected) and `limit_claim` (its representative claim).
//
// Over a WebSocket (websocket.go) the handshake's model.request (status 101)
// spans the connection and adds `transport`, `responses` (how many it
// carried) and `closed` (idle | rebind | drain, when the proxy closed it);
// each response on it has its own model.request (the route of the same path
// over HTTP, transport websocket, ttfb_ms from its response.create, and
// `prewarm` for a generate:false warm-up).
package main

import (
	"errors"
	"net/http"
	"net/http/httptrace"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

type reqState struct {
	start      time.Time
	path       string
	upgrade    bool // the request asks to switch protocols
	caller     string
	prof       *profile   // the binding's; nil before it is known
	rs         *routeSpec // nil: not (yet) on the profile's allowlist
	route      string     // rs.name
	concKey    string     // the profile's concurrency key, expanded
	held       time.Duration
	holdEnd    string // "" (never waited) | bound | timeout | cancelled
	sessionKey string
	key        string
	vars       map[string]string // never logged, never in an event
	lease      *lease
	connWait   *time.Timer // cancels the request while it queues for an upstream connection (proxy.go)
	ws         *wsTunnel   // a WS route, once switched
	swapped    bool
	proxied    bool
	leased     int64

	denyReason string
	denyErr    string // the denial's envelope error_type, if it has one
	ownErrType string
	resp       responsesFacts // a responses route: what its stream said (responses.go)
	status     int
	stream     bool
	limit      limitFacts // a 429's rate-limit headers (limitFactsOf)
	watched    bool       // the event stream was read for its facts (responses.go): not compressed
	// The upstream refused the call for credits: a 402, or OpenRouter's 403 once
	// a key's limit is spent (creditRefusal). Set when the error body's start is
	// read, which is before the request ends.
	creditRefused atomic.Bool

	// offsets from start in ns (+1 so 0 means unset); set from transport goroutines
	getConn, gotConn, wroteHeaders, firstByte, firstOut atomic.Int64
	reused                                              atomic.Bool
	bytesIn, bytesOut                                   atomic.Int64
	clientErr, upstreamReadErr, cancelled               atomic.Bool
	transportErr                                        string
}

func (s *reqState) since() int64 { return int64(time.Since(s.start)) + 1 }

// profileName is the event's profile: "" before the binding is known.
func (s *reqState) profileName() string {
	if s.prof == nil {
		return ""
	}
	return s.prof.name
}

func (s *reqState) trace(up *upstream) *httptrace.ClientTrace {
	return &httptrace.ClientTrace{
		GetConn: func(string) { s.getConn.CompareAndSwap(0, s.since()) },
		GotConn: func(i httptrace.GotConnInfo) {
			s.stopConnWait()
			s.gotConn.CompareAndSwap(0, s.since())
			s.reused.Store(i.Reused)
			if !i.Reused {
				up.poolMiss.Add(1)
			}
		},
		// A dial for this request has its own limits (upstream.go).
		ConnectStart:         func(string, string) { s.stopConnWait() },
		WroteHeaders:         func() { s.wroteHeaders.CompareAndSwap(0, s.since()) },
		GotFirstResponseByte: func() { s.firstByte.CompareAndSwap(0, s.since()) },
	}
}

func (s *reqState) stopConnWait() {
	if s.connWait != nil {
		s.connWait.Stop()
	}
}

// overheadPre: lease → upstream headers written, minus the connection wait.
func (s *reqState) overheadPre() (time.Duration, bool) {
	wh := s.wroteHeaders.Load()
	if wh == 0 || s.leased == 0 {
		return 0, false
	}
	d := wh - s.leased
	if gc, gt := s.getConn.Load(), s.gotConn.Load(); gc != 0 && gt >= gc {
		d -= gt - gc
	}
	return time.Duration(max(d, 0)), true
}

// overheadFirstByte: upstream first byte → first flush to the client.
func (s *reqState) overheadFirstByte() (time.Duration, bool) {
	fb, fo := s.firstByte.Load(), s.firstOut.Load()
	if fb == 0 || fo == 0 || fo < fb {
		return 0, false
	}
	return time.Duration(fo - fb), true
}

func (p *Proxy) finish(st *reqState, r *http.Request) {
	rec := recover()
	if rec != nil && !errors.Is(asError(rec), http.ErrAbortHandler) {
		panic(rec)
	}
	now := p.now()
	if st.holdEnd == "bound" || st.holdEnd == "timeout" {
		e := newEvent(now, "model.held")
		e.SessionKey = st.sessionKey
		e.Profile = st.profileName()
		e.DurationMs = msPtr(st.held)
		e.Outcome = "completed"
		if st.holdEnd == "timeout" {
			e.Outcome, e.ErrorType = "timed_out", "timeout"
		}
		e.Data = map[string]any{"held_ms": ms(st.held), "released": st.holdEnd}
		p.out.send(e)
	}
	if st.denyReason != "" {
		if ok, suppressed := p.refusals.allow(now, st.caller, st.denyReason); ok {
			e := newEvent(now, "model.denied")
			e.SessionKey = st.sessionKey
			e.Profile = st.profileName()
			e.Outcome = "failed"
			e.ErrorType = st.denyErr
			route := st.route
			if route == "" {
				route = "other"
			}
			e.Data = map[string]any{"reason": st.denyReason, "route": route, "suppressed": suppressed}
			p.out.send(e)
			logWarn("denied", "reason", st.denyReason, "error_type", st.denyErr, "profile", e.Profile, "route", route,
				"path", truncate(st.path, 120), "caller", st.caller, "session_key", st.sessionKey, "suppressed", suppressed)
		}
	}
	if st.proxied {
		p.out.send(p.requestEvent(st, r, now, rec != nil))
	}
	if p.statsHook != nil {
		p.statsHook(st)
	}
	if rec != nil {
		panic(rec)
	}
}

func (p *Proxy) requestEvent(st *reqState, r *http.Request, now time.Time, aborted bool) eventMsg {
	e := newEvent(now, "model.request")
	e.SessionKey = st.sessionKey
	e.Profile = st.profileName()
	e.DurationMs = msPtr(now.Sub(st.start))
	switch {
	case st.resp.completed.Load():
		// A client may hang up once it has read response.completed: the request is done, not cancelled.
		e.Outcome = "completed"
	case st.resp.streamError() != "":
		// The upstream answered 200, then sent an error in the stream; a client that hangs up on it did not cancel.
		e.Outcome, e.ErrorType = "failed", "provider_error"
		if st.resp.streamError() == streamRateLimited {
			e.ErrorType = "provider_rate_limited"
		}
	case st.cancelled.Load() || st.clientErr.Load() || r.Context().Err() != nil:
		e.Outcome = "cancelled"
	case st.transportErr != "":
		e.Outcome, e.ErrorType = "failed", "socket"
		if st.transportErr == "timeout" {
			e.ErrorType = "timeout"
		}
	case st.upstreamReadErr.Load() || aborted:
		e.Outcome, e.ErrorType = "failed", "socket"
	case st.status == http.StatusTooManyRequests:
		e.Outcome, e.ErrorType = "failed", "provider_rate_limited"
	case st.status >= 400:
		e.Outcome, e.ErrorType = "failed", "provider_error"
	default:
		e.Outcome = "completed"
	}
	data := map[string]any{"route": st.route, "stream": st.stream, "swapped": st.swapped}
	if st.status != 0 {
		data["status"] = st.status
	}
	if st.key != "" {
		data["key"] = st.key
	}
	if st.creditRefused.Load() {
		data["refusal"] = "credits"
	}
	if gc, gt := st.getConn.Load(), st.gotConn.Load(); gc != 0 && gt >= gc {
		data["conn_wait_ms"], data["conn_reused"] = ms(time.Duration(gt-gc)), st.reused.Load()
	}
	pre, ok1 := st.overheadPre()
	fb, ok2 := st.overheadFirstByte()
	if ok1 || ok2 {
		data["overhead_us"] = (pre + fb).Microseconds()
	}
	if wh, fbt := st.wroteHeaders.Load(), st.firstByte.Load(); wh != 0 && fbt >= wh {
		data["ttfb_ms"] = ms(time.Duration(fbt - wh))
	}
	if wh, fo := st.wroteHeaders.Load(), st.resp.firstOutput.Load(); wh != 0 && fo >= wh {
		data["first_output_ms"] = ms(time.Duration(fo - wh))
	}
	if st.stream && st.status == 200 {
		data["stream_watched"] = st.watched // false: compressed, so "no stream_error" proves nothing
	}
	if c := st.resp.streamError(); c != "" {
		data["stream_error"] = c
	}
	if t := st.resp.serviceTier(); t != "" {
		data["service_tier"] = t
	}
	st.limit.add(data)
	if st.ws != nil {
		st.ws.summary(data)
	}
	e.Data = data
	return e
}

// limitFacts is what a 429 says about the limit it hit. Header values only:
// no body, nothing from the request.
type limitFacts struct {
	ok          bool // a 429 was read
	retryAfterS int  // -1: absent, or a date
	shouldRetry string
	status      string
	claim       string
}

func limitFactsOf(status int, h http.Header) limitFacts {
	if status != http.StatusTooManyRequests {
		return limitFacts{}
	}
	f := limitFacts{
		ok:          true,
		retryAfterS: -1,
		shouldRetry: strings.ToLower(strings.TrimSpace(h.Get("X-Should-Retry"))),
		status:      limitName(h.Get("Anthropic-Ratelimit-Unified-Status")),
		claim:       limitName(h.Get("Anthropic-Ratelimit-Unified-Representative-Claim")),
	}
	if n, err := strconv.Atoi(strings.TrimSpace(h.Get("Retry-After"))); err == nil && n >= 0 {
		f.retryAfterS = n
	}
	return f
}

// limitName keeps a header's value only when it reads as a name: lower-case
// letters, digits and `_`, at most 32 of them (after trimming and
// lower-casing). Anything else is `other`, so no upstream free text is
// recorded; absent is "".
func limitName(v string) string {
	v = strings.ToLower(strings.TrimSpace(v))
	if v == "" {
		return ""
	}
	if len(v) > 32 {
		return "other"
	}
	for _, c := range v {
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_') {
			return "other"
		}
	}
	return v
}

func (f limitFacts) add(data map[string]any) {
	if !f.ok {
		return
	}
	if f.retryAfterS >= 0 {
		data["retry_after_s"] = f.retryAfterS
	}
	if f.shouldRetry == "true" || f.shouldRetry == "false" {
		data["should_retry"] = f.shouldRetry == "true"
	}
	if f.status != "" {
		data["limit_status"] = f.status
	}
	if f.claim != "" {
		data["limit_claim"] = f.claim
	}
}

func asError(v any) error {
	if err, ok := v.(error); ok {
		return err
	}
	return nil
}

func truncate(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}
