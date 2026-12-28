package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// The golden files in testdata/control are one JSON object per message type,
// exactly as it goes over the control socket (minus the newline), so a
// binder's test can read the same files. Binder → proxy files must decode
// into the frame's struct and encode back to the same object; proxy → binder
// files must equal what the proxy's structs encode to.

func golden(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "control", name+".json"))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func canon(t *testing.T, b []byte) any {
	t.Helper()
	var v any
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatalf("%s: %v", b, err)
	}
	return v
}

func sameJSON(t *testing.T, name string, got any) {
	t.Helper()
	b, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	if want := golden(t, name); !reflect.DeepEqual(canon(t, b), canon(t, want)) {
		t.Fatalf("%s.json:\n got %s\nwant %s", name, b, want)
	}
}

func decode(t *testing.T, name string, into any) {
	t.Helper()
	if err := json.Unmarshal(golden(t, name), into); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
}

func TestGoldenBinderToProxy(t *testing.T) {
	const caller, session = "abc123", "T0/C0/1700000000.000100"
	for name, want := range map[string]string{"bind": "bind", "bind-refuse": "bind", "release": "release", "request": "request", "synced": "synced"} {
		var head inHead
		decode(t, name, &head)
		if head.T != want {
			t.Fatalf("%s: t = %q", name, head.T)
		}
	}
	var b bindMsg
	decode(t, "bind", &b)
	if want := (bindMsg{ID: "b1", Caller: caller, SessionKey: session, Profile: "openai-key", Vars: map[string]string{"token": "sk-example"}, Key: "k1"}); !reflect.DeepEqual(b, want) {
		t.Fatalf("bind %+v", b)
	}
	sameJSON(t, "bind", struct {
		T string `json:"t"`
		bindMsg
	}{"bind", b})

	var br bindMsg
	decode(t, "bind-refuse", &br)
	if want := (bindMsg{Caller: caller, SessionKey: session, Mode: "refuse", Reason: "paused by its owner"}); !reflect.DeepEqual(br, want) {
		t.Fatalf("bind refuse %+v", br)
	}
	sameJSON(t, "bind-refuse", struct {
		T string `json:"t"`
		bindMsg
	}{"bind", br})

	var r releaseMsg
	decode(t, "release", &r)
	if r != (releaseMsg{Caller: caller}) {
		t.Fatalf("release %+v", r)
	}
	sameJSON(t, "release", struct {
		T string `json:"t"`
		releaseMsg
	}{"release", r})

	var q requestMsg
	decode(t, "request", &q)
	if want := (requestMsg{ID: "3f0e2a1c-5b7d-4e8f-9a0b-1c2d3e4f5a6b", Profile: "openai-key", Vars: map[string]string{"token": "sk-example"},
		Method: "GET", Path: "/v1/models", Query: "limit=1", Headers: map[string]string{"Accept": "application/json"}}); !reflect.DeepEqual(q, want) {
		t.Fatalf("request %+v", q)
	}
	sameJSON(t, "request", struct {
		T string `json:"t"`
		requestMsg
	}{"request", q})
}

func TestGoldenProxyToBinder(t *testing.T) {
	const caller, session, id = "abc123", "T0/C0/1700000000.000100", "3f0e2a1c-5b7d-4e8f-9a0b-1c2d3e4f5a6b"
	ps, err := compileProfiles(map[string]profileJSON{
		"openai-key": {Upstream: "https://api.example.com", Routes: map[string]routeJSON{"GET /v1/models": {}},
			Set: map[string]string{"Authorization": "Bearer {token}"}, Harness: map[string]any{"codex": map[string]any{}}},
		"plain": {Upstream: "https://api.example.com", Routes: map[string]routeJSON{"GET /v1/models": {}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	c := NewControl("3b8618e", testPlaceholder, ps)
	sameJSON(t, "hello", c.hello([]bindingInfo{
		{Caller: caller, SessionKey: session, Mode: modeProfile, Profile: "openai-key", Key: "k1"},
		{Caller: "def456", SessionKey: "T0/C0/1700000000.000200", Mode: modeRefuse},
	}))
	sameJSON(t, "bound", boundMsg{T: "bound", ID: "b1", Caller: caller, SessionKey: session, Key: "k1"})
	sameJSON(t, "refused", refusedMsg{T: "refused", ID: "b1", Caller: caller, Code: refuseCallerInUse, Message: "the caller is bound to another session"})
	sameJSON(t, "observed", observedMsg{T: "observed", SessionKey: session, Caller: caller, Key: "k1", Profile: "openai-key", Status: 429,
		Headers: map[string]string{"retry-after": "30"}, Body: `{"error":{"type":"rate_limit_exceeded"}}`})
	sameJSON(t, "observed-error", observedMsg{T: "observed", SessionKey: session, Caller: caller, Key: "k1", Profile: "openai-key", Error: "connect"})
	sameJSON(t, "response", responseMsg{T: "response", ID: id, Status: 200, Headers: map[string]string{"retry-after": "30"}, Body: `{"data":[]}`})
	sameJSON(t, "response-error", responseMsg{T: "response", ID: id, Error: responseUnreachable})
}
