// JS SPEC Convert portable launcher. No installation, uploads or filesystem routes.
package main

import (
	"crypto/rand"
	"crypto/subtle"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

//go:embed bundle.json
var embedded []byte

type asset struct {
	Type string
	Body []byte
}
type app struct {
	Headers  map[string]string
	Files    map[string]asset
	host     string
	archive  *launchFile
	sessions chan int
}

type launchFile struct {
	key, name string
	file      *os.File
	size      int64
	once      sync.Once
}

func openArchive(path string) (*launchFile, error) {
	invalid := errors.New("Choose one local ZIP or RAR file up to 512 MB.")
	path, err := filepath.Abs(path)
	if err != nil || !localPath(path) {
		return nil, invalid
	}
	ext := strings.ToLower(filepath.Ext(path))
	if ext != ".zip" && ext != ".rar" {
		return nil, invalid
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 512<<20 {
		return nil, invalid
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, invalid
	}
	opened, err := f.Stat()
	var header [8]byte
	_, readErr := f.ReadAt(header[:], 0)
	zip := string(header[:4]) == "PK\x03\x04" || string(header[:4]) == "PK\x05\x06"
	rar := string(header[:7]) == "Rar!\x1a\x07\x00" || string(header[:]) == "Rar!\x1a\x07\x01\x00"
	if err != nil || !os.SameFile(info, opened) || readErr != nil || (ext == ".zip" && !zip) || (ext == ".rar" && !rar) {
		f.Close()
		return nil, invalid
	}
	return &launchFile{key: rand.Text(), name: filepath.Base(path), file: f, size: info.Size()}, nil
}

func (f *launchFile) handoff(w http.ResponseWriter, r *http.Request) {
	sent := false
	if f != nil && r.Header.Get("Sec-Fetch-Site") == "same-origin" &&
		subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+f.key)) == 1 {
		f.once.Do(func() {
			sent = true
			defer f.file.Close()
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("X-Archive-Name", url.PathEscape(f.name))
			w.Header().Set("Content-Length", fmt.Sprint(f.size))
			io.CopyN(w, f.file, f.size)
		})
	}
	if !sent {
		http.NotFound(w, r)
	}
}

// Same proxy markers as lib/remote.mjs. The portable app never opts into remote access.
var proxy = regexp.MustCompile("(?i)^(tailscale-|x-forwarded|(forwarded|forwarded-for|via|x-real-ip|x-client-ip|true-client-ip|x-original-host|cf-connecting-ip|x-proxyuser-ip|x-cluster-client-ip|fastly-client-ip|x-original-forwarded-for|x-host|client-ip)$)")

func (a *app) direct(r *http.Request) bool {
	peer, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil || peer != "127.0.0.1" || r.Host != a.host || r.URL.IsAbs() || !strings.HasPrefix(r.RequestURI, "/") || strings.HasPrefix(r.RequestURI, "//") {
		return false
	}
	if origin := r.Header.Get("Origin"); origin != "" && origin != "http://"+a.host {
		return false
	}
	for k := range r.Header {
		if proxy.MatchString(strings.ReplaceAll(k, "_", "-")) {
			return false
		}
	}
	return true
}

func (a *app) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	for k, v := range a.Headers {
		w.Header().Set(k, v)
	}
	w.Header().Set("Cache-Control", "no-store")
	if !a.direct(r) {
		w.WriteHeader(http.StatusMisdirectedRequest)
		return
	}
	if (r.Method != "GET" && r.Method != "HEAD") || r.ContentLength != 0 || len(r.TransferEncoding) != 0 {
		w.Header().Set("Allow", "GET, HEAD")
		w.Header().Set("Connection", "close")
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	switch r.RequestURI {
	case "/desktop/session":
		if r.Method != "GET" || r.Header.Get("Sec-Fetch-Site") != "same-origin" {
			http.NotFound(w, r)
			return
		}
		a.sessions <- 1
		defer func() { a.sessions <- -1 }()
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, ": connected\n\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	case "/desktop/archive":
		if r.Method != "GET" {
			http.NotFound(w, r)
			return
		}
		a.archive.handoff(w, r)
	default:
		file, ok := a.Files[r.URL.Path]
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", file.Type)
		w.Header().Set("Content-Length", fmt.Sprint(len(file.Body)))
		if r.Method == "GET" {
			w.Write(file.Body)
		}
	}
}

// A startup deadline prevents orphaned processes. Allow a short gap for a refresh.
func idle(sessions <-chan int, startup, grace time.Duration) {
	timer := time.NewTimer(startup)
	n := 0
	for {
		select {
		case <-timer.C:
			return
		case delta := <-sessions:
			n += delta
			if n == 0 {
				timer.Reset(grace)
			} else {
				timer.Stop()
			}
		}
	}
}

func run(args []string) error {
	var a app
	if err := json.Unmarshal(embedded, &a); err != nil {
		return errors.New("Unable to read the bundled app.")
	}
	manual := len(args) > 0 && args[0] == "--no-open"
	if manual {
		args = args[1:]
	}
	if len(args) > 1 {
		return errors.New("Open one ZIP or RAR at a time. You can also drop multiple files into Convert.")
	}
	var err error
	if len(args) == 1 {
		a.archive, err = openArchive(args[0])
		if err != nil {
			return err
		}
		defer a.archive.file.Close()
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return errors.New("Could not start Convert on this PC.")
	}
	defer listener.Close()
	a.host = listener.Addr().String()
	a.sessions = make(chan int)
	server := http.Server{Handler: &a, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 32 << 10}
	address := "http://" + a.host + "/"
	if a.archive != nil {
		address += "#open=" + a.archive.key
	}
	if manual {
		fmt.Println(address)
	} else if err := openWindow(address); err != nil {
		return err
	}
	go func() { idle(a.sessions, 90*time.Second, 8*time.Second); server.Close() }()
	if err := server.Serve(listener); err != http.ErrServerClosed {
		return err
	}
	return nil
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		showError(err.Error())
		os.Exit(1)
	}
}
