package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testApp(t *testing.T) *app {
	t.Helper()
	a := &app{host: "127.0.0.1:54321"}
	if err := json.Unmarshal(embedded, a); err != nil {
		t.Fatal(err)
	}
	return a
}

func (a *app) request(method, path string, body io.Reader) *http.Request {
	r := httptest.NewRequest(method, path, body)
	r.Host = a.host
	r.RemoteAddr = "127.0.0.1:49000"
	r.Header.Set("Sec-Fetch-Site", "same-origin")
	return r
}

func (a *app) check(t *testing.T, r *http.Request, want int) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	a.ServeHTTP(w, r)
	if w.Code != want {
		t.Fatalf("%s %s: got %d, want %d", r.Method, r.RequestURI, w.Code, want)
	}
	if w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Content-Security-Policy") == "" {
		t.Fatal("missing safeguards")
	}
	return w
}

func TestBundledApp(t *testing.T) {
	a := testApp(t)
	for path, marker := range map[string]string{
		"/": "JS SPEC", "/health": `"ok":true`, "/pwa.js": "/desktop/session",
		"/licenses.txt": "Go Authors", "/convert/video.js": "resizeVideo", "/archive-worker.js": "archiveJob",
	} {
		w := a.check(t, a.request("GET", path, nil), 200)
		if !strings.Contains(w.Body.String(), marker) {
			t.Fatalf("%s missing %s", path, marker)
		}
		head := a.check(t, a.request("HEAD", path, nil), 200)
		if head.Body.Len() != 0 || head.Header().Get("Content-Length") != w.Header().Get("Content-Length") {
			t.Fatalf("%s invalid HEAD", path)
		}
	}
	for _, path := range []string{"/sw.js", "/manifest.webmanifest", "/../go.mod", "/desktop/archive", "/desktop/archive?path=other.zip", "/bundle.json"} {
		a.check(t, a.request("GET", path, nil), 404)
	}
}

func TestDirectReadOnly(t *testing.T) {
	a := testApp(t)
	for key, value := range map[string]string{"Origin": "https://example.org", "Via": "x", "Tailscale_User_Login": "x", "X-forwarded-for": "127.0.0.1", "CF_Connecting_IP": "127.0.0.1"} {
		r := a.request("GET", "/", nil)
		r.Header.Set(key, value)
		a.check(t, r, 421)
	}
	r := a.request("GET", "/", nil)
	r.RemoteAddr = "192.0.2.9:80"
	a.check(t, r, 421)
	r = a.request("GET", "/", nil)
	r.Host = "localhost:12345"
	a.check(t, r, 421)
	for _, target := range []string{"http://" + a.host + "/", "//example.org/"} {
		a.check(t, a.request("GET", target, nil), 421)
	}
	for _, method := range []string{"POST", "PUT", "OPTIONS", "DELETE"} {
		a.check(t, a.request(method, "/", nil), 405)
	}
	a.check(t, a.request("GET", "/", strings.NewReader("no uploads")), 405)
}

func TestExplorerHandoff(t *testing.T) {
	a := testApp(t)
	dir := t.TempDir()
	name := "One # été + 2.ZIP"
	payload := []byte("PK\x03\x04test payload")
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, payload, 0600); err != nil {
		t.Fatal(err)
	}
	f, err := openArchive(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.file.Close()
	a.archive = f
	r := a.request("GET", "/desktop/archive", nil)
	a.check(t, r, 404)
	r.Header.Set("Authorization", "Bearer invalid")
	a.check(t, r, 404)
	r.Header.Set("Authorization", "Bearer "+f.key)
	r.Header.Set("Sec-Fetch-Site", "cross-site")
	a.check(t, r, 404)
	r.Header.Set("Sec-Fetch-Site", "same-origin")
	r.Method = "HEAD"
	a.check(t, r, 404)
	r.Method = "GET"
	w := a.check(t, r, 200)
	if !bytes.Equal(w.Body.Bytes(), payload) || w.Header().Get("X-Archive-Name") != url.PathEscape(name) {
		t.Fatal("incorrect archive or name")
	}
	a.check(t, r, 404)
	if b, err := os.ReadFile(path); err != nil || !bytes.Equal(b, payload) {
		t.Fatal("archive modified")
	}
}

func TestInvalidInput(t *testing.T) {
	dir := t.TempDir()
	for name, data := range map[string]string{"wrong.rar": "PK\x03\x04test", "notes.zip": "plain text", "hello.txt": "PK\x03\x04test", "empty.zip": ""} {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := openArchive(path); err == nil {
			t.Fatal("accepted", name)
		}
	}
	if _, err := openArchive(dir); err == nil {
		t.Fatal("accepted directory")
	}
}

func TestLifetime(t *testing.T) {
	changes := make(chan int, 5)
	done := make(chan struct{})
	changes <- 1
	go func() { idle(changes, 100*time.Millisecond, 30*time.Millisecond); close(done) }()
	// Refresh, then close just one of two open windows.
	changes <- -1
	changes <- 1
	changes <- 1
	changes <- -1
	select {
	case <-done:
		t.Fatal("exited with a window open")
	case <-time.After(150 * time.Millisecond):
	}
	changes <- -1
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("launcher did not exit")
	}
}

func TestLargeArchiveLimit(t *testing.T) {
	path := filepath.Join(t.TempDir(), "large.zip")
	if err := os.WriteFile(path, []byte("PK\x03\x04test"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(path, 101<<20); err != nil {
		t.Fatal(err)
	}
	f, err := openArchive(path)
	if err != nil {
		t.Fatal(err)
	}
	f.file.Close()
	if err := os.Truncate(path, (512<<20)+1); err != nil {
		t.Fatal(err)
	}
	if _, err := openArchive(path); err == nil {
		t.Fatal("accepted archive beyond 512 MB")
	}
}
