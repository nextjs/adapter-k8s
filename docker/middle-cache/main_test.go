package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func fixture(t *testing.T) (*fileCache, string, string) {
	t.Helper()
	dir := t.TempDir()
	name := "asset % é.txt"
	if err := os.WriteFile(filepath.Join(dir, name), []byte("asset bytes"), 0600); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { root.Close() })
	c, err := newFileCache(root, []asset{{FilePath: name}})
	if err != nil {
		t.Fatal(err)
	}
	h := sha256.Sum256([]byte(name))
	return c, hex.EncodeToString(h[:]), filepath.Join(dir, name)
}

func TestAuthorizationAndHeadersOnEveryHit(t *testing.T) {
	c, id, file := fixture(t)
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		if r.Header.Get(requestHeader) != "1" || r.Header.Get(assetHeader) != "" {
			t.Error("untrusted handoff headers")
		}
		if r.RequestURI != "/rewrite%20me?x=1&x=2" || r.Host != "app.example" || r.Header.Get("X-Forwarded-Proto") != "https" {
			t.Error("routing proof inputs changed")
		}
		w.Header().Add("Set-Cookie", fmt.Sprintf("visit=%d", n))
		w.Header().Add("Set-Cookie", "other=1")
		w.Header().Set("X-Middleware-User", r.Header.Get("Authorization"))
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Vary", "Cookie")
		if r.Header.Get("Authorization") == "denied" {
			http.Error(w, "denied", 403)
			return
		}
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set(assetHeader, id)
		w.Header().Set("Content-Length", "0")
	}))
	defer upstream.Close()
	target, _ := url.Parse(upstream.URL)
	proxy := httptest.NewServer(proxyHandler(c, target))
	defer proxy.Close()
	var etag string
	for i, user := range []string{"alice", "bob", "denied", "carol"} {
		r, _ := http.NewRequest("GET", proxy.URL+"/rewrite%20me?x=1&x=2", nil)
		r.Host = "app.example"
		r.Header.Set("Authorization", user)
		r.Header.Set("X-Forwarded-Proto", "https")
		r.Header.Set(assetHeader, "forged")
		r.Header.Set(requestHeader, "forged")
		if i >= 2 {
			r.Header.Set("If-None-Match", etag)
		}
		res, err := proxy.Client().Do(r)
		if err != nil {
			t.Fatal(err)
		}
		b, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		if res.Header.Get(assetHeader) != "" || res.Header.Get(requestHeader) != "" {
			t.Fatal("private headers leaked")
		}
		if res.Header.Get("X-Middleware-User") != user || len(res.Header.Values("Set-Cookie")) != 2 || res.Header.Values("Set-Cookie")[0] != fmt.Sprintf("visit=%d", i+1) {
			t.Fatal("middleware headers were lost or cached")
		}
		if res.Header.Get("Cache-Control") != "no-cache" || res.Header.Get("Vary") != "Cookie" {
			t.Fatal("cache policy changed")
		}
		switch i {
		case 0, 1:
			if res.StatusCode != 200 || string(b) != "asset bytes" {
				t.Fatalf("asset: %d %q", res.StatusCode, b)
			}
			etag = res.Header.Get("ETag")
			if etag == "" {
				t.Fatal("missing etag")
			}
		case 2:
			if res.StatusCode != 403 {
				t.Fatal("warm cache bypassed authorization")
			}
		case 3:
			if res.StatusCode != 304 || len(b) != 0 {
				t.Fatal("conditional request did not reauthorize")
			}
		}
		// Proves subsequent responses use cached bytes rather than rereading the file.
		if i == 0 {
			if err := os.Remove(file); err != nil {
				t.Fatal(err)
			}
		}
	}
	if calls.Load() != 4 {
		t.Fatal("middleware skipped")
	}
}

func TestFileSemantics(t *testing.T) {
	c, id, _ := fixture(t)
	for _, tc := range []struct {
		method, header, value string
		status                int
		body                  string
	}{
		{"GET", "", "", 200, "asset bytes"},
		{"HEAD", "", "", 200, ""},
		{"GET", "Range", "bytes=1-3", 206, "sse"},
		{"GET", "If-None-Match", `W/"custom"`, 304, ""},
		{"GET", "If-Match", `"wrong"`, 412, ""},
	} {
		r := httptest.NewRequest(tc.method, "/asset", nil)
		if tc.header != "" {
			r.Header.Set(tc.header, tc.value)
		}
		w := httptest.NewRecorder()
		w.Header().Set("ETag", `"custom"`)
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("Cache-Control", "no-cache")
		c.serve(w, r, id)
		if w.Code != tc.status || w.Body.String() != tc.body {
			t.Fatalf("%s %s: %d %q", tc.method, tc.header, w.Code, w.Body.String())
		}
		if tc.method == "HEAD" && w.Header().Get("Content-Length") != "11" {
			t.Fatal("HEAD size lost")
		}
	}
}

func TestInventoryAndBuildIsolation(t *testing.T) {
	c, id, file := fixture(t)
	other, _, _ := fixture(t)
	w := httptest.NewRecorder()
	c.serve(w, httptest.NewRequest("GET", "/", nil), id)
	if err := os.WriteFile(file, []byte("changed build"), 0600); err != nil {
		t.Fatal(err)
	}
	if other.get(id) != nil {
		t.Fatal("cache shared between builds")
	}
	for _, name := range []string{"../escape", "/etc/passwd"} {
		if _, err := newFileCache(c.root, []asset{{FilePath: name}}); err == nil {
			t.Fatal("escaping inventory admitted")
		}
	}
	if err := os.Symlink("/etc/passwd", filepath.Join(filepath.Dir(file), "escape")); err != nil {
		t.Fatal(err)
	}
	if _, err := newFileCache(c.root, []asset{{FilePath: "escape"}}); err == nil {
		t.Fatal("symlink escape admitted")
	}
	prerenders, err := newFileCache(c.root, []asset{{FilePath: "missing.html", Prerender: true}})
	if err != nil || len(prerenders.assets) != 0 {
		t.Fatal("prerender entered inventory")
	}
	w = httptest.NewRecorder()
	c.serve(w, httptest.NewRequest("GET", "/", nil), "forged")
	if w.Code != 502 || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("unknown asset did not fail closed")
	}
}

func TestBoundedCacheAndConcurrentReads(t *testing.T) {
	c, id, _ := fixture(t)
	var wg sync.WaitGroup
	for range 32 {
		wg.Go(func() {
			w := httptest.NewRecorder()
			c.serve(w, httptest.NewRequest("GET", "/", nil), id)
			if w.Code != 200 || w.Body.String() != "asset bytes" {
				t.Error("concurrent read failed")
			}
		})
	}
	wg.Wait()
	for i := 0; i < maxEntries+10; i++ {
		c.put(&cachedFile{id: fmt.Sprint(i), data: []byte("x")})
	}
	if c.lru.Len() != maxEntries || c.get(id) != nil {
		t.Fatal("entry eviction failed")
	}
	for i := 0; i < 70; i++ {
		c.put(&cachedFile{id: fmt.Sprintf("large-%d", i), data: make([]byte, maxFileBytes)})
	}
	if c.size > maxCacheBytes {
		t.Fatal("byte budget exceeded")
	}
	for range cap(c.reads) {
		c.reads <- struct{}{}
	}
	w := httptest.NewRecorder()
	c.serve(w, httptest.NewRequest("GET", "/", nil), id)
	if w.Body.String() != "asset bytes" {
		t.Fatal("admission saturation did not stream disk")
	}
}

func TestDynamicStreamingAndWebSocket(t *testing.T) {
	c, _, _ := fixture(t)
	finish := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/socket" {
			conn, rw, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			defer conn.Close()
			fmt.Fprint(rw, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
			rw.Flush()
			b := make([]byte, 4)
			if _, err := io.ReadFull(rw, b); err == nil {
				conn.Write(b)
			}
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: first\n\n")
		w.(http.Flusher).Flush()
		<-finish
		fmt.Fprint(w, "data: last\n\n")
	}))
	defer upstream.Close()
	target, _ := url.Parse(upstream.URL)
	proxy := httptest.NewServer(proxyHandler(c, target))
	defer proxy.Close()
	client := proxy.Client()
	client.Timeout = 3 * time.Second
	res, err := client.Get(proxy.URL + "/stream")
	close(finish)
	if err != nil {
		t.Fatal(err)
	}
	b, err := io.ReadAll(res.Body)
	res.Body.Close()
	if err != nil || !strings.Contains(string(b), "data: last") {
		t.Fatal("stream lost")
	}
	addr := strings.TrimPrefix(proxy.URL, "http://")
	conn, err := net.DialTimeout("tcp", addr, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(3 * time.Second))
	fmt.Fprintf(conn, "GET /socket HTTP/1.1\r\nHost: %s\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n", addr)
	rw := bufio.NewReader(conn)
	upgrade, err := http.ReadResponse(rw, &http.Request{Method: "GET"})
	if err != nil || upgrade.StatusCode != 101 {
		t.Fatalf("upgrade failed: %v", err)
	}
	conn.Write([]byte("ping"))
	pong := make([]byte, 4)
	if _, err = io.ReadFull(rw, pong); err != nil || string(pong) != "ping" {
		t.Fatal("upgrade tunnel failed", err)
	}
}

func TestShutdownDrainsInFlightResponse(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	finish := make(chan struct{})
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-finish
		fmt.Fprint(w, "complete")
	})}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- serveUntilStopped(ctx, server, listener) }()
	result := make(chan string, 1)
	go func() {
		client := &http.Client{Timeout: 3 * time.Second}
		res, err := client.Get("http://" + listener.Addr().String())
		if err != nil {
			result <- err.Error()
			return
		}
		defer res.Body.Close()
		body, _ := io.ReadAll(res.Body)
		result <- string(body)
	}()
	<-started
	cancel()
	select {
	case err := <-done:
		t.Fatalf("returned before draining: %v", err)
	case <-time.After(25 * time.Millisecond):
	}
	close(finish)
	if body := <-result; body != "complete" {
		t.Fatal("dropped response", body)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestUpstreamIdleConnTimeoutAndReuse(t *testing.T) {
	if got := upstreamIdleConnTimeout(""); got != 60*time.Second {
		t.Fatalf("default idle timeout = %v, want 60s", got)
	}
	if got := upstreamIdleConnTimeout("75000"); got != 60*time.Second {
		t.Fatalf("75000ms idle timeout = %v, want 60s", got)
	}
	if got := upstreamIdleConnTimeout("30000"); got != 15*time.Second {
		t.Fatalf("30000ms idle timeout = %v, want 15s", got)
	}
	if got := upstreamIdleConnTimeout("10000"); got != 5*time.Second {
		t.Fatalf("10000ms idle timeout = %v, want 5s", got)
	}
	if got := upstreamIdleConnTimeout("invalid"); got != 60*time.Second {
		t.Fatalf("invalid idle timeout = %v, want 60s", got)
	}

	c, _, _ := fixture(t)
	var conns atomic.Int32
	upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "ok")
	}))
	upstream.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			conns.Add(1)
		}
	}
	upstream.Start()
	defer upstream.Close()

	target, _ := url.Parse(upstream.URL)
	proxy := httptest.NewServer(newProxyHandler(c, target, 80*time.Millisecond))
	defer proxy.Close()

	get := func() {
		t.Helper()
		res, err := proxy.Client().Get(proxy.URL + "/ping")
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if res.StatusCode != 200 || string(b) != "ok" {
			t.Fatalf("unexpected response: %d %q", res.StatusCode, b)
		}
	}

	// Back-to-back requests reuse the single idle upstream connection.
	get()
	get()
	if got := conns.Load(); got != 1 {
		t.Fatalf("expected 1 reused upstream conn, got %d", got)
	}
	// After exceeding IdleConnTimeout, Go closes the idle socket cleanly and dials a new one.
	time.Sleep(130 * time.Millisecond)
	get()
	if got := conns.Load(); got != 2 {
		t.Fatalf("expected fresh upstream conn after idle timeout, got %d", got)
	}
}

func TestUpstreamProxyErrorLogsAndReturnsBadGateway(t *testing.T) {
	c, _, _ := fixture(t)
	closed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	target, _ := url.Parse(closed.URL)
	closed.Close()

	var logBuf bytes.Buffer
	origOut := log.Writer()
	log.SetOutput(&logBuf)
	t.Cleanup(func() { log.SetOutput(origOut) })

	proxy := httptest.NewServer(proxyHandler(c, target))
	defer proxy.Close()

	res, err := proxy.Client().Get(proxy.URL + "/dynamic")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502", res.StatusCode)
	}
	if !strings.Contains(string(b), "Bad Gateway") || strings.Contains(string(b), "Asset unavailable") {
		t.Fatalf("body = %q, want Bad Gateway distinct from Asset unavailable", b)
	}
	if res.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", res.Header.Get("Cache-Control"))
	}
	if !strings.Contains(logBuf.String(), "middle cache upstream error") {
		t.Fatalf("expected upstream error log, got %q", logBuf.String())
	}
}

func TestLargeAssetCachesEtagAcrossSaturatedReads(t *testing.T) {
	dir := t.TempDir()
	name := "bundle.js"
	payload := bytes.Repeat([]byte("a"), maxFileBytes+4096)
	if err := os.WriteFile(filepath.Join(dir, name), payload, 0600); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { root.Close() })
	c, err := newFileCache(root, []asset{{FilePath: name}})
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte(name))
	id := hex.EncodeToString(sum[:])

	w := httptest.NewRecorder()
	c.serve(w, httptest.NewRequest("GET", "/bundle.js", nil), id)
	if w.Code != 200 || w.Body.Len() != len(payload) {
		t.Fatalf("first GET: %d len=%d", w.Code, w.Body.Len())
	}
	etag := w.Header().Get("ETag")
	if etag == "" {
		t.Fatal("missing etag for >1 MiB asset")
	}

	// Saturate c.reads to prove subsequent HEAD / If-None-Match do not re-hash or drop ETag.
	for range cap(c.reads) {
		c.reads <- struct{}{}
	}

	r304 := httptest.NewRequest("GET", "/bundle.js", nil)
	r304.Header.Set("If-None-Match", etag)
	w304 := httptest.NewRecorder()
	c.serve(w304, r304, id)
	if w304.Code != http.StatusNotModified || w304.Body.Len() != 0 {
		t.Fatalf("conditional GET under read saturation: %d len=%d", w304.Code, w304.Body.Len())
	}

	wHead := httptest.NewRecorder()
	c.serve(wHead, httptest.NewRequest("HEAD", "/bundle.js", nil), id)
	if wHead.Code != 200 || wHead.Header().Get("ETag") != etag || wHead.Header().Get("Content-Length") != strconv.Itoa(len(payload)) {
		t.Fatalf("HEAD under read saturation: %d etag=%q len=%q", wHead.Code, wHead.Header().Get("ETag"), wHead.Header().Get("Content-Length"))
	}

	for i := range maxEntries + 10 {
		c.putLargeEtag(fmt.Sprintf("large-%d", i), `"e"`)
	}
	if c.largeEtagsLRU.Len() != maxEntries {
		t.Fatalf("largeEtags len = %d, want %d", c.largeEtagsLRU.Len(), maxEntries)
	}
}

func TestNonOriginFormUrlsRejected(t *testing.T) {
	c, _, _ := fixture(t)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("upstream should not receive non-origin-form request %q", r.RequestURI)
		w.WriteHeader(200)
	}))
	defer upstream.Close()
	target, _ := url.Parse(upstream.URL)
	proxy := httptest.NewServer(proxyHandler(c, target))
	defer proxy.Close()

	addr := strings.TrimPrefix(proxy.URL, "http://")
	for _, rawReq := range []string{
		"GET http://evil.example/secret HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n",
		"CONNECT evil.example:443 HTTP/1.1\r\nHost: evil.example:443\r\nConnection: close\r\n\r\n",
	} {
		conn, err := net.DialTimeout("tcp", addr, time.Second)
		if err != nil {
			t.Fatal(err)
		}
		conn.SetDeadline(time.Now().Add(2 * time.Second))
		fmt.Fprint(conn, rawReq)
		res, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: "GET"})
		conn.Close()
		if err != nil {
			t.Fatal(err)
		}
		if res.StatusCode != http.StatusBadRequest {
			t.Fatalf("req %q: status = %d, want 400", rawReq, res.StatusCode)
		}
		if res.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("req %q: Cache-Control = %q, want no-store", rawReq, res.Header.Get("Cache-Control"))
		}
	}

	// Direct handler test for asterisk-form RequestURI (net/http intercepts OPTIONS * before handlers).
	req := httptest.NewRequest("GET", "/", nil)
	req.RequestURI = "*"
	w := httptest.NewRecorder()
	proxyHandler(c, target).ServeHTTP(w, req)
	if w.Code != http.StatusBadRequest || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("asterisk-form RequestURI: status=%d cache-control=%q", w.Code, w.Header().Get("Cache-Control"))
	}
}

func TestErrorAnd503ClearStaleHeaders(t *testing.T) {
	c, id, _ := fixture(t)

	seedStaleHeaders := func(h http.Header) {
		h.Set("Content-Encoding", "br")
		h.Set("Cache-Tag", "page-tag")
		h.Set("X-Next-Cache-Tags", "internal-tag")
		h.Set("ETag", `"stale"`)
		h.Set("Content-Length", "999")
	}
	assertCleared := func(t *testing.T, h http.Header) {
		t.Helper()
		for _, name := range []string{"Content-Encoding", "Cache-Tag", "X-Next-Cache-Tags", "ETag"} {
			if got := h.Get(name); got != "" {
				t.Fatalf("stale header %s was not cleared: %q", name, got)
			}
		}
		if h.Get("Cache-Control") != "no-store" {
			t.Fatalf("Cache-Control = %q, want no-store", h.Get("Cache-Control"))
		}
	}

	// 502 assetError
	w502 := httptest.NewRecorder()
	seedStaleHeaders(w502.Header())
	c.serve(w502, httptest.NewRequest("GET", "/", nil), "missing")
	if w502.Code != http.StatusBadGateway || !strings.Contains(w502.Body.String(), "Asset unavailable") {
		t.Fatalf("assetError: %d %q", w502.Code, w502.Body.String())
	}
	assertCleared(t, w502.Header())

	// 503 capacity exhausted
	for range cap(c.serves) {
		c.serves <- struct{}{}
	}
	w503 := httptest.NewRecorder()
	seedStaleHeaders(w503.Header())
	c.serve(w503, httptest.NewRequest("GET", "/", nil), id)
	if w503.Code != http.StatusServiceUnavailable {
		t.Fatalf("saturated serves: %d", w503.Code)
	}
	assertCleared(t, w503.Header())
}

func TestSlowReaderProgressTimeoutReleasesServeSlot(t *testing.T) {
	dir := t.TempDir()
	bigName := "big.bin"
	// 8 MiB exceeds loopback TCP send+recv buffers so a client that stops reading blocks Write.
	bigPayload := bytes.Repeat([]byte("z"), 8<<20)
	smallName := "small.txt"
	if err := os.WriteFile(filepath.Join(dir, bigName), bigPayload, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, smallName), []byte("hi"), 0600); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { root.Close() })
	c, err := newFileCache(root, []asset{{FilePath: bigName}, {FilePath: smallName}})
	if err != nil {
		t.Fatal(err)
	}
	c.serves = make(chan struct{}, 1)
	c.writeTimeout = 60 * time.Millisecond

	bigSum := sha256.Sum256([]byte(bigName))
	bigID := hex.EncodeToString(bigSum[:])
	smallSum := sha256.Sum256([]byte(smallName))
	smallID := hex.EncodeToString(smallSum[:])

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/big":
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set(assetHeader, bigID)
			w.Header().Set("Content-Length", "0")
		case "/small":
			w.Header().Set("Content-Type", "text/plain")
			w.Header().Set(assetHeader, smallID)
			w.Header().Set("Content-Length", "0")
		case "/sse":
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, "data: 1\n\n")
			w.(http.Flusher).Flush()
			// Exceed c.writeTimeout (60ms) to verify the cleared deadline does not kill SSE.
			time.Sleep(150 * time.Millisecond)
			fmt.Fprint(w, "data: 2\n\n")
			w.(http.Flusher).Flush()
		}
	}))
	defer upstream.Close()
	target, _ := url.Parse(upstream.URL)
	proxy := httptest.NewServer(proxyHandler(c, target))
	defer proxy.Close()

	// Stalled raw TCP reader requests /big and never reads, holding the sole c.serves slot.
	addr := strings.TrimPrefix(proxy.URL, "http://")
	stalled, err := net.DialTimeout("tcp", addr, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer stalled.Close()
	fmt.Fprintf(stalled, "GET /big HTTP/1.1\r\nHost: %s\r\n\r\n", addr)

	// Wait until the progress write deadline aborts the stalled serve and frees the slot.
	deadline := time.Now().Add(3 * time.Second)
	for {
		res, err := proxy.Client().Get(proxy.URL + "/small")
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if res.StatusCode == 200 && string(body) == "hi" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("stalled reader wedged c.serves slot (last status %d)", res.StatusCode)
		}
		time.Sleep(25 * time.Millisecond)
	}

	// Verify keep-alive connection reuse from /small (asset) -> /sse (streaming > writeTimeout).
	keepAliveClient := &http.Client{
		Transport: &http.Transport{MaxIdleConnsPerHost: 1, MaxConnsPerHost: 1},
		Timeout:   3 * time.Second,
	}
	res1, err := keepAliveClient.Get(proxy.URL + "/small")
	if err != nil {
		t.Fatal(err)
	}
	io.ReadAll(res1.Body)
	res1.Body.Close()

	res2, err := keepAliveClient.Get(proxy.URL + "/sse")
	if err != nil {
		t.Fatal(err)
	}
	sseBody, err := io.ReadAll(res2.Body)
	res2.Body.Close()
	if err != nil || !strings.Contains(string(sseBody), "data: 2") {
		t.Fatalf("SSE after asset on same keep-alive conn failed: err=%v body=%q", err, sseBody)
	}
}

func TestAssetErrorsDoNotInheritFreshness(t *testing.T) {
	c, id, _ := fixture(t)
	for _, tc := range []struct {
		header, value string
		status        int
	}{
		{"If-Match", `"old"`, 412}, {"Range", "bytes=55-99", 416},
	} {
		t.Run(tc.header, func(t *testing.T) {
			r := httptest.NewRequest("GET", "/asset", nil)
			r.Header.Set(tc.header, tc.value)
			w := httptest.NewRecorder()
			w.Header().Set("Cache-Control", "public, max-age=3600")
			w.Header().Set("Cache-Tag", "build-current")
			w.Header().Set("Content-Encoding", "gzip")
			w.Header().Set("ETag", `"current"`)
			w.Header().Set("Vary", "Accept-Encoding")
			c.serve(w, r, id)
			h := w.Result().Header
			if w.Code != tc.status || h.Get("Cache-Control") != "no-store" || h.Get("Cache-Tag") != "" || h.Get("ETag") != "" || h.Get("Content-Encoding") != "" || h.Get("Vary") != "Accept-Encoding" {
				t.Fatalf("unexpected error policy %d %v", w.Code, h)
			}
			if tc.status == 416 && h.Get("Content-Range") != "bytes */11" {
				t.Fatalf("missing unsatisfied range: %v", h)
			}
		})
	}
}
