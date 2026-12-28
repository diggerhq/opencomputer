// What a Responses stream (a route with format `responses`) says about its
// own request, read as the client reads it: when its first output item came
// (the model's own first token, as opposed to `ttfb_ms`, which
// `response.created` ends), the service tier it was served on, and whether
// it reached `response.completed`. A client such as Codex closes its
// connection once it has read `response.completed`, before the upstream's
// end; without the last fact every such finished request would be reported
// as cancelled.
//
// Every event stream (Messages too) is also read for an error the upstream
// sends after its 200: an `error` event or `response.failed`. Without it such
// a request would be reported as completed. Only its class is kept
// (`streamError`), never its text; a compressed stream is not read, and
// model.request says so (`stream_watched`).
//
// Invariants: nothing is read ahead of the client, nothing is buffered beyond
// a short tail kept to match markers split across reads, and nothing from the
// stream but these three facts is kept; a compressed body is not watched.
package main

import (
	"bytes"
	"io"
	"sync/atomic"
)

var (
	// Quoted JSON: model output inside the stream escapes its quotes, so it cannot match.
	markOutput    = []byte(`"type":"response.output_item.added"`)
	markCompleted = []byte(`"type":"response.completed"`)
	markTier      = []byte(`"service_tier":"`)
	// Quoted, so the model's own text cannot match: rate_limit_error (Anthropic), rate_limit_exceeded (OpenAI).
	markRateLimit  = []byte(`"rate_limit_`)
	markOverloaded = [][]byte{[]byte(`"overloaded_error"`), []byte(`"server_is_overloaded"`)}
	// An error event: its SSE line (a raw newline cannot occur inside an event's JSON, so the model's
	// text cannot match it), else its JSON type, compact or with a space after the colon.
	markErrors = [][]byte{
		[]byte("\nevent: error"), []byte("\nevent:error"),
		[]byte("\nevent: response.failed"), []byte("\nevent:response.failed"),
		[]byte(`"type":"error"`), []byte(`"type": "error"`),
		[]byte(`"type":"response.failed"`), []byte(`"type": "response.failed"`),
	}
)

// Stream error classes, `data.stream_error` of model.request.
const (
	streamRateLimited = "rate_limited"
	streamOverloaded  = "overloaded"
	streamOther       = "other"
)

// sniffTail: a marker, or the tier marker and its value, fits in it.
const sniffTail = 64

// responsesFacts are set from the client's reads; read once the request ended.
type responsesFacts struct {
	firstOutput atomic.Int64 // offset from the request's start in ns (+1 so 0 means unset)
	completed   atomic.Bool
	tier        atomic.Value // string
	streamErr   atomic.Value // string: a stream error's class; other until the event names one
}

func (f *responsesFacts) streamError() string {
	s, _ := f.streamErr.Load().(string)
	return s
}

func (f *responsesFacts) serviceTier() string {
	s, _ := f.tier.Load().(string)
	return s
}

type responsesBody struct {
	io.ReadCloser
	st        *reqState
	responses bool // a responses route: its own facts too, not only errors
	scan      tailScan
}

// watchStream reads an event stream for an error; on a responses route also for its facts.
func watchStream(st *reqState, body io.ReadCloser, responses bool) io.ReadCloser {
	b := &responsesBody{ReadCloser: body, st: st, responses: responses}
	b.scan.tail = append(b.scan.tail, '\n') // the stream's first line starts a line too
	return b
}

func (b *responsesBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if n > 0 {
		b.see(p[:n])
	}
	return n, err
}

func (b *responsesBody) see(chunk []byte) {
	b.match(b.scan.seam(chunk))
	b.match(chunk)
	b.scan.keep(chunk)
}

// match notes the facts in buf; the tier is the last one named (response.completed's is the one served).
func (b *responsesBody) match(buf []byte) {
	f := &b.st.resp
	// An event split across reads names its class after its start: other until then, then the class.
	switch f.streamError() {
	case "":
		if containsAny(buf, markErrors) {
			f.streamErr.CompareAndSwap(nil, streamErrorClass(buf))
		}
	case streamOther:
		if c := streamErrorClass(buf); c != streamOther {
			f.streamErr.CompareAndSwap(streamOther, c)
		}
	}
	if !b.responses {
		return
	}
	if f.firstOutput.Load() == 0 && bytes.Contains(buf, markOutput) {
		f.firstOutput.CompareAndSwap(0, b.st.since())
	}
	if !f.completed.Load() && bytes.Contains(buf, markCompleted) {
		f.completed.Store(true)
	}
	if t, ok := tierIn(buf); ok {
		f.tier.Store(t)
	}
}

// tailScan finds markers of up to sniffTail bytes split across two pieces
// of a stream: match each piece and its seam with the one before.
type tailScan struct {
	tail []byte // the last sniffTail bytes seen
	edge []byte // tail + the next piece's first sniffTail bytes
}

// seam is the bytes either side of the seam before chunk; keep(chunk) follows.
func (s *tailScan) seam(chunk []byte) []byte {
	s.edge = append(append(s.edge[:0], s.tail...), chunk[:min(len(chunk), sniffTail)]...)
	return s.edge
}

func (s *tailScan) keep(chunk []byte) {
	s.tail = append(s.tail, chunk[max(0, len(chunk)-sniffTail):]...)
	s.tail = s.tail[:copy(s.tail, s.tail[max(0, len(s.tail)-sniffTail):])]
}

func (s *tailScan) reset() { s.tail = s.tail[:0] }

// tierIn is the last service tier buf names.
func tierIn(buf []byte) (string, bool) {
	i := bytes.LastIndex(buf, markTier)
	if i < 0 {
		return "", false
	}
	v := buf[i+len(markTier):]
	if j := bytes.IndexByte(v, '"'); j > 0 && j <= 32 {
		return string(v[:j]), true
	}
	return "", false
}

// streamErrorClass is the class buf names; other when it names none (a class
// we do not name, or one still to come in a later read).
func streamErrorClass(buf []byte) string {
	switch {
	case bytes.Contains(buf, markRateLimit):
		return streamRateLimited
	case containsAny(buf, markOverloaded):
		return streamOverloaded
	}
	return streamOther
}

func containsAny(buf []byte, marks [][]byte) bool {
	for _, m := range marks {
		if bytes.Contains(buf, m) {
			return true
		}
	}
	return false
}
