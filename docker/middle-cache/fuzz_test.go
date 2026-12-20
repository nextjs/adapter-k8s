package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// FuzzUpstreamIdleConnTimeout fuzzes parsing and clamping of ADAPTER_K8S_KEEP_ALIVE_TIMEOUT_MS.
func FuzzUpstreamIdleConnTimeout(f *testing.F) {
	seeds := []string{
		"",
		"0",
		"-1",
		"1",
		"2",
		"1000",
		"10000",
		"19999",
		"20000",
		"20001",
		"30000",
		"75000",
		"86400000",
		"86400001",
		"9223372036854775807",
		"-9223372036854775808",
		"99999999999999999999999999",
		"  75000\t\n ",
		"+15000",
		"1e5",
		"invalid",
		"NaN",
	}
	for _, s := range seeds {
		f.Add(s)
	}

	f.Fuzz(func(t *testing.T, env string) {
		got := upstreamIdleConnTimeout(env)
		if got <= 0 {
			t.Fatalf("upstreamIdleConnTimeout(%q) = %v, want > 0", env, got)
		}

		ms, err := strconv.ParseInt(strings.TrimSpace(env), 10, 64)
		if err == nil && ms > 0 && ms <= 86_400_000 {
			keepAlive := time.Duration(ms) * time.Millisecond
			if got >= keepAlive {
				t.Fatalf("upstreamIdleConnTimeout(%q) = %v, must be strictly < keepAlive %v", env, got, keepAlive)
			}
		} else {
			want := defaultUpstreamKeepAlive - upstreamIdleConnMargin
			if got != want {
				t.Fatalf("upstreamIdleConnTimeout(%q) = %v, want fallback %v", env, got, want)
			}
		}
	})
}

// FuzzNewFileCacheManifest fuzzes JSON manifest parsing and os.Root containment/inventory checks.
func FuzzNewFileCacheManifest(f *testing.F) {
	f.Add([]byte(`[{"filePath":"ok.txt","prerender":false,"status":200}]`))
	f.Add([]byte(`[{"filePath":"sub/nested.js","prerender":false,"status":0}]`))
	f.Add([]byte(`[{"filePath":"../escape","prerender":false,"status":200}]`))
	f.Add([]byte(`[{"filePath":"/etc/passwd","prerender":false,"status":200}]`))
	f.Add([]byte(`[{"filePath":"escape_link","prerender":false,"status":200}]`))
	f.Add([]byte(`[{"filePath":"sub","prerender":false,"status":200}]`))
	f.Add([]byte(`[{"filePath":"missing.html","prerender":true,"status":200}]`))
	f.Add([]byte(`[{"filePath":"missing.html","prerender":false,"status":404}]`))
	f.Add([]byte(`[{"filePath":"ok.txt","prerender":false,"status":-1}]`))
	f.Add([]byte(`[{"filePath":"","prerender":false,"status":200}]`))
	f.Add([]byte(`[{"filePath":"ok.txt\u0000bad","prerender":false,"status":200}]`))
	f.Add([]byte(`[]`))

	dir := f.TempDir()
	outsideDir := f.TempDir()
	outsideFile := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("secret"), 0600); err != nil {
		f.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "ok.txt"), []byte("hello"), 0600); err != nil {
		f.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "empty.txt"), nil, 0600); err != nil {
		f.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "sub"), 0700); err != nil {
		f.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "sub", "nested.js"), []byte("console.log(1)"), 0600); err != nil {
		f.Fatal(err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(dir, "escape_link")); err != nil {
		f.Fatal(err)
	}
	if err := os.Symlink("ok.txt", filepath.Join(dir, "internal_link")); err != nil {
		f.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		f.Fatal(err)
	}
	f.Cleanup(func() { root.Close() })

	allowedRealPaths := map[string]bool{
		filepath.Join(dir, "ok.txt"):           true,
		filepath.Join(dir, "empty.txt"):        true,
		filepath.Join(dir, "sub", "nested.js"): true,
	}

	f.Fuzz(func(t *testing.T, raw []byte) {
		var manifest []asset
		if err := json.Unmarshal(raw, &manifest); err != nil {
			// Also test raw string directly as a single asset FilePath.
			manifest = []asset{{FilePath: string(raw)}}
		}
		if len(manifest) > 64 {
			manifest = manifest[:64]
		}
		cache, err := newFileCache(root, manifest)
		if err != nil {
			return
		}

		// Verify every admitted entry strictly resolves to a regular file inside root.
		for id, fp := range cache.assets {
			h := sha256.Sum256([]byte(fp))
			if id != hex.EncodeToString(h[:]) {
				t.Fatalf("inventory key mismatch for %q: got %q", fp, id)
			}
			fObj, openErr := root.Open(fp)
			if openErr != nil {
				t.Fatalf("admitted path %q cannot be opened: %v", fp, openErr)
			}
			info, statErr := fObj.Stat()
			fObj.Close()
			if statErr != nil || !info.Mode().IsRegular() {
				t.Fatalf("admitted path %q is not regular file", fp)
			}
			resolved, evalErr := filepath.EvalSymlinks(filepath.Join(dir, fp))
			if evalErr != nil || !allowedRealPaths[resolved] {
				t.Fatalf("admitted path %q escaped allowed corpus (resolved=%q, err=%v)", fp, resolved, evalErr)
			}
		}

		// Verify skipped entries never entered inventory.
		for _, a := range manifest {
			if a.Prerender || (a.Status != 0 && a.Status != 200) {
				// Only assert if no other eligible entry in manifest shares the exact same FilePath.
				eligibleDup := false
				for _, other := range manifest {
					if other.FilePath == a.FilePath && !other.Prerender && (other.Status == 0 || other.Status == 200) {
						eligibleDup = true
						break
					}
				}
				if !eligibleDup {
					h := sha256.Sum256([]byte(a.FilePath))
					if _, exists := cache.assets[hex.EncodeToString(h[:])]; exists {
						t.Fatalf("ineligible asset %+v entered inventory", a)
					}
				}
			}
		}
	})
}

// FuzzFileCacheLRU fuzzes LRU get/put and largeEtag get/put eviction invariants.
func FuzzFileCacheLRU(f *testing.F) {
	f.Add([]byte{0, 1, 0, 10, 1, 1, 2, 1, 3, 1})
	f.Add([]byte{0, 0, 255, 255, 0, 1, 255, 255, 0, 2, 0, 0})
	f.Add([]byte{2, 5, 3, 5, 2, 6, 3, 6})

	f.Fuzz(func(t *testing.T, ops []byte) {
		dir := t.TempDir()
		root, err := os.OpenRoot(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer root.Close()
		c, err := newFileCache(root, nil)
		if err != nil {
			t.Fatal(err)
		}

		// Keep per-entry data within maxFileBytes so this fuzz target thoroughly explores
		// multi-entry eviction invariants without tripping the >maxCacheBytes panic immediately.
		for i := 0; i+3 < len(ops); i += 4 {
			op := ops[i] % 4
			id := fmt.Sprintf("k-%d", ops[i+1])
			sz := int(binary.BigEndian.Uint16(ops[i+2 : i+4])) // 0..65535 bytes
			switch op {
			case 0: // put small/medium file
				c.put(&cachedFile{id: id, data: make([]byte, sz), etag: `"` + id + `"`})
			case 1: // get
				got := c.get(id)
				if got != nil && got.id != id {
					t.Fatalf("get(%q) returned entry with id %q", id, got.id)
				}
			case 2: // putLargeEtag
				c.putLargeEtag(id, `"`+id+`"`)
			case 3: // getLargeEtag
				got := c.getLargeEtag(id)
				if got != "" && got != `"`+id+`"` {
					t.Fatalf("getLargeEtag(%q) = %q", id, got)
				}
			}

			// Verify invariants after every operation.
			c.mu.Lock()
			if len(c.entries) != c.lru.Len() {
				c.mu.Unlock()
				t.Fatalf("entries map len (%d) != lru len (%d)", len(c.entries), c.lru.Len())
			}
			if c.lru.Len() > maxEntries {
				c.mu.Unlock()
				t.Fatalf("lru len %d > maxEntries %d", c.lru.Len(), maxEntries)
			}
			if c.size < 0 || c.size > maxCacheBytes {
				c.mu.Unlock()
				t.Fatalf("cache size %d out of bounds [0, %d]", c.size, maxCacheBytes)
			}
			sum := 0
			for e := c.lru.Front(); e != nil; e = e.Next() {
				cf := e.Value.(*cachedFile)
				sum += len(cf.data)
				if c.entries[cf.id] != e {
					c.mu.Unlock()
					t.Fatalf("entries[%q] pointer mismatch", cf.id)
				}
			}
			if sum != c.size {
				c.mu.Unlock()
				t.Fatalf("tracked size %d != actual sum %d", c.size, sum)
			}
			if len(c.largeEtags) != c.largeEtagsLRU.Len() || c.largeEtagsLRU.Len() > maxEntries {
				c.mu.Unlock()
				t.Fatalf("largeEtags invariant violated: map=%d lru=%d", len(c.largeEtags), c.largeEtagsLRU.Len())
			}
			c.mu.Unlock()
		}
	})
}

// FuzzServeConditionalAndRange fuzzes fileCache.serve with arbitrary HTTP methods,
// conditional request headers, Range headers, preset upstream headers, and saturation modes.
func FuzzServeConditionalAndRange(f *testing.F) {
	f.Add("GET", "bytes=0-3", "", "", "", "", `"custom"`, "text/plain", "public, max-age=3600", "", uint8(0))
	f.Add("HEAD", "bytes=1-4, 6-8", "", "", "", "", "", "application/javascript", "no-cache", "gzip", uint8(0))
	f.Add("GET", "bytes=999-1000", `"wrong"`, "", "", "", `"current"`, "text/plain", "public, max-age=60", "br", uint8(0))
	f.Add("GET", "bytes=0-5", "", `W/"custom"`, "", `"custom"`, `"custom"`, "text/plain", "public", "", uint8(0))
	f.Add("GET", "bytes=-5", "", "*", "Mon, 02 Jan 2006 15:04:05 GMT", "", "", "text/plain", "public", "", uint8(1))
	f.Add("GET", "bytes=0-0", "", "", "", "", "", "text/plain", "public", "", uint8(2)) // empty file
	f.Add("GET", "bytes=-0", "", "", "", "", "", "text/plain", "public", "", uint8(0))  // suffix-0 on non-empty
	f.Add("GET", "bytes=-0", "", "", "", "", "", "text/plain", "public", "", uint8(2))  // suffix-0 on empty
	f.Add("GET", "bytes=-5", "", "", "", "", "", "text/plain", "public", "", uint8(2))  // suffix-N on empty
	f.Add("GET", "bytes=0-3, -0", "", "", "", "", "", "text/plain", "public", "", uint8(0))
	f.Add("GET", "bytes=0-100, 0-100, 0-100", "", "", "", "", "", "", "public", "", uint8(0))
	f.Add("GET", "items=0-5", "", "", "", "", "", "text/plain", "public", "", uint8(0))
	f.Add("POST", "", "", "", "", "", "", "text/plain", "public", "", uint8(3)) // unknown id
	f.Add("GET", "", "", "", "", "", "", "text/plain", "public", "", uint8(4))  // large file (>1 MiB)
	f.Add("HEAD", "bytes=0-10, 20-30", "", "", "", "", "", "application/octet-stream", "public", "", uint8(4))

	dir := f.TempDir()
	smallPayload := []byte("0123456789abcdef-middle-cache-asset!")
	emptyPayload := []byte{}
	largePayload := bytes.Repeat([]byte("L"), maxFileBytes+2048)

	if err := os.WriteFile(filepath.Join(dir, "small.txt"), smallPayload, 0600); err != nil {
		f.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "empty.txt"), emptyPayload, 0600); err != nil {
		f.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "large.bin"), largePayload, 0600); err != nil {
		f.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		f.Fatal(err)
	}
	f.Cleanup(func() { root.Close() })

	manifest := []asset{
		{FilePath: "small.txt"},
		{FilePath: "empty.txt"},
		{FilePath: "large.bin"},
	}
	sumOf := func(name string) string {
		h := sha256.Sum256([]byte(name))
		return hex.EncodeToString(h[:])
	}
	smallID := sumOf("small.txt")
	emptyID := sumOf("empty.txt")
	largeID := sumOf("large.bin")

	c, err := newFileCache(root, manifest)
	if err != nil {
		f.Fatal(err)
	}

	f.Fuzz(func(t *testing.T, method, rangeHdr, ifMatch, ifNoneMatch, ifModSince, ifRange, presetETag, contentType, cacheControl, contentEncoding string, mode uint8) {
		// Sanitize method to valid ASCII HTTP token chars so httptest.NewRequest doesn't panic on our test setup.
		if method == "" {
			method = "GET"
		}
		for i := 0; i < len(method); i++ {
			ch := method[i]
			if ch <= 0x20 || ch >= 0x7f || strings.ContainsRune(`()<>@,;:\"/[]?={}`, rune(ch)) {
				method = "GET"
				break
			}
		}

		var id string
		var expected []byte
		isUnknown := false
		switch mode % 6 {
		case 0:
			id = smallID
			expected = smallPayload
		case 1:
			// Cold read on small file (evict first).
			c.mu.Lock()
			if e := c.entries[smallID]; e != nil {
				c.size -= len(e.Value.(*cachedFile).data)
				c.lru.Remove(e)
				delete(c.entries, smallID)
			}
			c.mu.Unlock()
			id = smallID
			expected = smallPayload
		case 2:
			id = emptyID
			expected = emptyPayload
		case 3:
			id = "unknown-" + method
			isUnknown = true
		case 4:
			id = largeID
			expected = largePayload
		case 5:
			// Saturated c.reads on small file (cold miss -> stream disk).
			id = smallID
			expected = smallPayload
		}

		// Saturate reads for mode%6 == 5.
		saturatedReads := 0
		if mode%6 == 5 {
			c.mu.Lock()
			if e := c.entries[smallID]; e != nil {
				c.size -= len(e.Value.(*cachedFile).data)
				c.lru.Remove(e)
				delete(c.entries, smallID)
			}
			c.mu.Unlock()
			for saturatedReads < cap(c.reads) {
				select {
				case c.reads <- struct{}{}:
					saturatedReads++
				default:
					goto doneReads
				}
			}
		doneReads:
			defer func() {
				for range saturatedReads {
					<-c.reads
				}
			}()
		}

		r := httptest.NewRequest(method, "/asset", nil)
		if rangeHdr != "" {
			r.Header.Set("Range", rangeHdr)
		}
		if ifMatch != "" {
			r.Header.Set("If-Match", ifMatch)
		}
		if ifNoneMatch != "" {
			r.Header.Set("If-None-Match", ifNoneMatch)
		}
		if ifModSince != "" {
			r.Header.Set("If-Modified-Since", ifModSince)
		}
		if ifRange != "" {
			r.Header.Set("If-Range", ifRange)
		}

		w := httptest.NewRecorder()
		if presetETag != "" {
			w.Header().Set("ETag", presetETag)
		}
		if contentType != "" {
			w.Header().Set("Content-Type", contentType)
		}
		if cacheControl != "" {
			w.Header().Set("Cache-Control", cacheControl)
		}
		if contentEncoding != "" {
			w.Header().Set("Content-Encoding", contentEncoding)
		}
		w.Header().Set("Cache-Tag", "build-tag")
		w.Header().Set("X-Next-Cache-Tags", "internal-tag")
		w.Header().Set("Content-Length", "0")

		servesBefore := len(c.serves)
		c.serve(w, r, id)
		if len(c.serves) != servesBefore {
			t.Fatalf("c.serves slot leaked: before=%d after=%d", servesBefore, len(c.serves))
		}

		res := w.Result()
		body := w.Body.Bytes()

		if isUnknown {
			if res.StatusCode != http.StatusBadGateway {
				t.Fatalf("unknown id returned %d, want 502", res.StatusCode)
			}
		}

		if res.StatusCode >= 400 {
			if got := res.Header.Get("Cache-Control"); got != "no-store" {
				t.Fatalf("status %d leaked Cache-Control=%q (want no-store)", res.StatusCode, got)
			}
			for _, hdr := range []string{"ETag", "Content-Encoding", "Cache-Tag", "X-Next-Cache-Tags"} {
				if got := res.Header.Get(hdr); got != "" {
					t.Fatalf("status %d leaked %s=%q", res.StatusCode, hdr, got)
				}
			}
		}

		if method == "HEAD" && len(body) != 0 && res.StatusCode < 400 {
			t.Fatalf("HEAD status %d returned non-empty body (%d bytes)", res.StatusCode, len(body))
		}

		if res.StatusCode == http.StatusNotModified {
			if len(body) != 0 {
				t.Fatalf("304 returned body (%d bytes)", len(body))
			}
			for _, hdr := range []string{"Content-Type", "Content-Encoding", "Content-Length"} {
				if got := res.Header.Get(hdr); got != "" {
					t.Fatalf("304 retained %s=%q", hdr, got)
				}
			}
		}

		if res.StatusCode == http.StatusOK && method != "HEAD" {
			if !bytes.Equal(body, expected) {
				t.Fatalf("200 body mismatch: got %d bytes, want %d bytes", len(body), len(expected))
			}
		}

		if res.StatusCode == http.StatusPartialContent && method != "HEAD" {
			cr := res.Header.Get("Content-Range")
			if cr != "" {
				// Single-range response: verify exact byte slice against expected payload.
				var start, end, total int64
				if _, err := fmt.Sscanf(cr, "bytes %d-%d/%d", &start, &end, &total); err != nil {
					t.Fatalf("malformed Content-Range %q: %v", cr, err)
				}
				if total != int64(len(expected)) || start < 0 || end < start || end >= total {
					t.Fatalf("invalid Content-Range %q for len=%d", cr, len(expected))
				}
				if !bytes.Equal(body, expected[start:end+1]) {
					t.Fatalf("206 range %q body mismatch", cr)
				}
			}
		}
	})
}

// FuzzProgressDeadlineWriter fuzzes chunked writes, status-code header scrubbing, and write deadlines.
type deadlineRecorder struct {
	*httptest.ResponseRecorder
	deadlineCalls int
	maxWriteLen   int
	failAfter     int
	written       int
	flushed       bool
}

func (d *deadlineRecorder) SetWriteDeadline(t time.Time) error {
	d.deadlineCalls++
	return nil
}

func (d *deadlineRecorder) Flush() {
	d.flushed = true
	d.ResponseRecorder.Flush()
}

func (d *deadlineRecorder) Write(p []byte) (int, error) {
	if len(p) > d.maxWriteLen {
		d.maxWriteLen = len(p)
	}
	if d.failAfter >= 0 && d.written+len(p) > d.failAfter {
		rem := d.failAfter - d.written
		if rem < 0 {
			rem = 0
		}
		if rem > 0 {
			n, _ := d.ResponseRecorder.Write(p[:rem])
			d.written += n
			return n, errors.New("injected write error")
		}
		return 0, errors.New("injected write error")
	}
	n, err := d.ResponseRecorder.Write(p)
	d.written += n
	return n, err
}

func FuzzProgressDeadlineWriter(f *testing.F) {
	f.Add(200, []byte("hello"), int64(50), -1)
	f.Add(412, []byte{}, int64(10), -1)
	f.Add(416, []byte("invalid range\n"), int64(10), -1)
	f.Add(502, []byte("err"), int64(0), -1)
	f.Add(200, bytes.Repeat([]byte("A"), 70000), int64(30), -1)
	f.Add(200, bytes.Repeat([]byte("B"), 70000), int64(30), 40000)
	f.Add(200, []byte{}, int64(30), -1)

	f.Fuzz(func(t *testing.T, status int, payload []byte, timeoutMs int64, failAfter int) {
		// Clamp status to valid HTTP status code range (100..599) so ResponseRecorder doesn't panic.
		if status < 100 || status > 599 {
			status = 200 + (status%400+400)%400
		}
		if len(payload) > 128*1024 {
			payload = payload[:128*1024]
		}
		if failAfter < -1 {
			failAfter = -1
		}
		var timeout time.Duration
		if timeoutMs > 0 {
			if timeoutMs > 60_000 {
				timeoutMs = 60_000
			}
			timeout = time.Duration(timeoutMs) * time.Millisecond
		}

		rec := &deadlineRecorder{
			ResponseRecorder: httptest.NewRecorder(),
			failAfter:        failAfter,
		}
		rec.Header().Set("Cache-Control", "public, max-age=3600")
		rec.Header().Set("Cache-Tag", "tag1")
		rec.Header().Set("X-Next-Cache-Tags", "tag2")
		rec.Header().Set("Content-Encoding", "gzip")
		rec.Header().Set("ETag", `"v1"`)
		rec.Header().Set("Content-Length", "999")

		rc := http.NewResponseController(rec)
		pw := &progressDeadlineWriter{
			ResponseWriter: rec,
			rc:             rc,
			timeout:        timeout,
		}

		pw.WriteHeader(status)
		bodyAllowed := status >= 200 && status != http.StatusNoContent && status != http.StatusNotModified
		var n int
		var err error
		if bodyAllowed {
			n, err = pw.Write(payload)
		}

		if status >= 400 {
			if got := rec.Header().Get("Cache-Control"); got != "no-store" {
				t.Fatalf("status %d Cache-Control = %q, want no-store", status, got)
			}
			for _, hdr := range []string{"Content-Encoding", "Cache-Tag", "X-Next-Cache-Tags", "ETag"} {
				if got := rec.Header().Get(hdr); got != "" {
					t.Fatalf("status %d did not clear %s=%q", status, hdr, got)
				}
			}
		}

		if bodyAllowed {
			if failAfter < 0 || failAfter >= len(payload) {
				if err != nil {
					t.Fatalf("unexpected write error: %v", err)
				}
				if n != len(payload) {
					t.Fatalf("wrote %d bytes, want %d", n, len(payload))
				}
				if !bytes.Equal(rec.Body.Bytes(), payload) {
					t.Fatalf("written bytes mismatch")
				}
			} else {
				if err == nil {
					t.Fatalf("expected error with failAfter=%d len=%d", failAfter, len(payload))
				}
				if n != failAfter {
					t.Fatalf("partial write count %d != failAfter %d", n, failAfter)
				}
				if !bytes.Equal(rec.Body.Bytes(), payload[:failAfter]) {
					t.Fatalf("partial written bytes mismatch")
				}
			}
		}

		if timeout > 0 && bodyAllowed && len(payload) > 0 {
			if rec.maxWriteLen > 32*1024 {
				t.Fatalf("chunk size exceeded 32 KiB: got %d", rec.maxWriteLen)
			}
			if rec.deadlineCalls < 2 {
				t.Fatalf("expected deadline set on WriteHeader and Write, got %d calls", rec.deadlineCalls)
			}
		}
	})
}

// FuzzProxyRequestAndHandoff fuzzes raw HTTP/1.1 requests through proxyHandler,
// checking origin-form enforcement, forwarding-header preservation, hop-by-hop handling,
// private header stripping, and upstream asset handoff (including edge cases).
func FuzzProxyRequestAndHandoff(f *testing.F) {
	f.Add("GET", "/static/app.js?v=1&a=2", "app.example", "https", "for=1.2.3.4", "", "", uint8(0), 200, "")
	f.Add("GET", "http://evil.example/secret", "evil.example", "http", "", "", "", uint8(0), 200, "")
	f.Add("CONNECT", "evil.example:443", "evil.example:443", "", "", "", "", uint8(0), 200, "")
	f.Add("GET", "//evil.example/secret", "app.example", "https", "", "", "", uint8(0), 200, "")
	f.Add("GET", "/a%20b?x=1;y=2", "app.example", "https", "for=10.0.0.1", "X-Forwarded-Proto, X-Adapter-Middle-Cache", "bytes=0-4", uint8(1), 200, "")
	f.Add("HEAD", "/asset", "app.example", "https", "", "", "", uint8(1), 200, "")
	f.Add("POST", "/asset", "app.example", "https", "", "", "", uint8(1), 200, "upstream-body")
	f.Add("GET", "/asset", "app.example", "https", "", "", "", uint8(1), 403, "forbidden")
	f.Add("GET", "/asset", "app.example", "https", "", "", "", uint8(2), 200, "ignored-body") // invalid asset id
	f.Add("GET", "/dynamic", "app.example", "https", "", "", "", uint8(0), 200, "hello dynamic")

	origLog := log.Writer()
	log.SetOutput(io.Discard)
	f.Cleanup(func() { log.SetOutput(origLog) })

	dir := f.TempDir()
	assetBody := []byte("middle-cache-verified-asset-payload")
	if err := os.WriteFile(filepath.Join(dir, "app.js"), assetBody, 0600); err != nil {
		f.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		f.Fatal(err)
	}
	f.Cleanup(func() { root.Close() })

	cache, err := newFileCache(root, []asset{{FilePath: "app.js"}})
	if err != nil {
		f.Fatal(err)
	}
	sum := sha256.Sum256([]byte("app.js"))
	validID := hex.EncodeToString(sum[:])

	type upstreamBehavior struct {
		mode   uint8
		status int
		body   string
	}
	var currentBehavior atomic.Pointer[upstreamBehavior]
	var upstreamHits atomic.Int64
	var upstreamViolation atomic.Pointer[string]

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		if r.Header.Get(requestHeader) != "1" {
			msg := fmt.Sprintf("missing/forged %s=%q", requestHeader, r.Header.Get(requestHeader))
			upstreamViolation.Store(&msg)
		}
		if r.Header.Get(assetHeader) != "" {
			msg := fmt.Sprintf("client forged %s=%q reached upstream", assetHeader, r.Header.Get(assetHeader))
			upstreamViolation.Store(&msg)
		}

		b := currentBehavior.Load()
		status := b.status
		if status < 200 || status > 599 {
			status = 200
		}

		// Always echo private request header on response to ensure proxy strips it.
		w.Header().Set(requestHeader, "leaked")
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("Cache-Control", "public, max-age=3600")
		w.Header().Set("X-Observed-Proto", r.Header.Get("X-Forwarded-Proto"))
		w.Header().Set("X-Observed-Forwarded", r.Header.Get("Forwarded"))

		switch b.mode % 3 {
		case 0: // Normal dynamic response (no asset handoff).
			w.WriteHeader(status)
			if r.Method != "HEAD" && status != http.StatusNoContent && status != http.StatusNotModified {
				_, _ = io.WriteString(w, b.body)
			}
		case 1: // Valid asset handoff.
			w.Header().Set(assetHeader, validID)
			w.WriteHeader(status)
			if r.Method != "HEAD" && status != http.StatusNoContent && status != http.StatusNotModified {
				_, _ = io.WriteString(w, b.body)
			}
		case 2: // Invalid/forged asset ID from upstream.
			w.Header().Set(assetHeader, "nonexistent-asset-id")
			w.WriteHeader(status)
			if r.Method != "HEAD" && status != http.StatusNoContent && status != http.StatusNotModified {
				_, _ = io.WriteString(w, b.body)
			}
		}
	}))
	f.Cleanup(upstream.Close)

	target, err := url.Parse(upstream.URL)
	if err != nil {
		f.Fatal(err)
	}
	handler := newProxyHandler(cache, target, 10*time.Second)

	sanitizeHeaderVal := func(s string) string {
		s = strings.ReplaceAll(s, "\r", "")
		s = strings.ReplaceAll(s, "\n", "")
		s = strings.TrimSpace(s)
		return s
	}

	f.Fuzz(func(t *testing.T, method, rawTarget, host, xfProto, forwarded, connHdr, rangeHdr string, mode uint8, upStatus int, upBody string) {
		if len(rawTarget) > 512 || len(upBody) > 4096 {
			return
		}
		if strings.ContainsAny(method, " \t\r\n") || strings.ContainsAny(rawTarget, " \t\r\n") {
			return
		}
		if method == "" {
			method = "GET"
		}
		if host == "" {
			host = "app.example"
		}
		host = sanitizeHeaderVal(host)
		xfProto = sanitizeHeaderVal(xfProto)
		forwarded = sanitizeHeaderVal(forwarded)
		connHdr = sanitizeHeaderVal(connHdr)
		rangeHdr = sanitizeHeaderVal(rangeHdr)

		var rawReq strings.Builder
		fmt.Fprintf(&rawReq, "%s %s HTTP/1.1\r\n", method, rawTarget)
		fmt.Fprintf(&rawReq, "Host: %s\r\n", host)
		fmt.Fprintf(&rawReq, "%s: forged-by-client\r\n", assetHeader)
		fmt.Fprintf(&rawReq, "%s: forged-by-client\r\n", requestHeader)
		if xfProto != "" {
			fmt.Fprintf(&rawReq, "X-Forwarded-Proto: %s\r\n", xfProto)
		}
		if forwarded != "" {
			fmt.Fprintf(&rawReq, "Forwarded: %s\r\n", forwarded)
		}
		if connHdr != "" {
			fmt.Fprintf(&rawReq, "Connection: %s\r\n", connHdr)
		}
		if rangeHdr != "" {
			fmt.Fprintf(&rawReq, "Range: %s\r\n", rangeHdr)
		}
		rawReq.WriteString("\r\n")

		req, err := http.ReadRequest(bufio.NewReader(strings.NewReader(rawReq.String())))
		if err != nil {
			return // Malformed HTTP/1.1 rejected by net/http parser before handler runs.
		}
		defer req.Body.Close()
		req = req.WithContext(context.Background())

		// Normalize status so we know what upstream will emit.
		if upStatus < 200 || upStatus > 599 {
			upStatus = 200
		}
		currentBehavior.Store(&upstreamBehavior{mode: mode, status: upStatus, body: upBody})
		upstreamViolation.Store(nil)
		hitsBefore := upstreamHits.Load()

		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		res := rec.Result()
		resBody := rec.Body.Bytes()

		// Invariant 1: Private headers MUST NEVER leak to client.
		if got := res.Header.Get(assetHeader); got != "" {
			t.Fatalf("leaked %s=%q to client", assetHeader, got)
		}
		if got := res.Header.Get(requestHeader); got != "" {
			t.Fatalf("leaked %s=%q to client", requestHeader, got)
		}

		// Invariant 2: Non-origin-form URLs MUST be rejected with 400 and never reach upstream.
		if req.URL.Scheme != "" || !strings.HasPrefix(req.RequestURI, "/") {
			if res.StatusCode != http.StatusBadRequest {
				t.Fatalf("non-origin-form %q got status %d, want 400", req.RequestURI, res.StatusCode)
			}
			if res.Header.Get("Cache-Control") != "no-store" {
				t.Fatalf("400 missing Cache-Control: no-store")
			}
			if upstreamHits.Load() != hitsBefore {
				t.Fatalf("non-origin-form %q reached upstream", req.RequestURI)
			}
			return
		}

		// Invariant 3: Upstream security checks.
		if v := upstreamViolation.Load(); v != nil {
			t.Fatalf("upstream security violation: %s", *v)
		}

		// If RoundTrip failed (e.g., invalid HTTP method / header rejected by Transport), proxyError returns 502.
		if upstreamHits.Load() == hitsBefore {
			if res.StatusCode != http.StatusBadGateway || res.Header.Get("Cache-Control") != "no-store" {
				t.Fatalf("transport error without upstream hit gave %d Cache-Control=%q", res.StatusCode, res.Header.Get("Cache-Control"))
			}
			return
		}

		// Invariant 4: Forwarding headers must survive even if listed in Connection.
		if res.StatusCode != http.StatusBadGateway && res.StatusCode != http.StatusServiceUnavailable {
			if xfProto != "" && res.Header.Get("X-Observed-Proto") != xfProto {
				t.Fatalf("X-Forwarded-Proto lost: sent %q, upstream saw %q (Connection=%q)", xfProto, res.Header.Get("X-Observed-Proto"), connHdr)
			}
			if forwarded != "" && res.Header.Get("X-Observed-Forwarded") != forwarded {
				t.Fatalf("Forwarded lost: sent %q, upstream saw %q (Connection=%q)", forwarded, res.Header.Get("X-Observed-Forwarded"), connHdr)
			}
		}

		// Invariant 5: Asset handoff semantics.
		switch mode % 3 {
		case 1: // Valid asset handoff.
			if upStatus != 200 || (req.Method != "GET" && req.Method != "HEAD") {
				if res.StatusCode != http.StatusBadGateway {
					t.Fatalf("handoff on status=%d method=%q returned %d, want 502", upStatus, req.Method, res.StatusCode)
				}
				if res.Header.Get("Cache-Control") != "no-store" {
					t.Fatalf("handoff 502 leaked Cache-Control=%q", res.Header.Get("Cache-Control"))
				}
				if bytes.Contains(resBody, assetBody) {
					t.Fatalf("handoff error leaked asset bytes")
				}
			} else if res.StatusCode == http.StatusOK && req.Method == "GET" {
				if !bytes.Equal(resBody, assetBody) {
					t.Fatalf("asset handoff 200 body mismatch: got %q, want %q", resBody, assetBody)
				}
			}
		case 2: // Invalid asset ID from upstream MUST fail closed with 502.
			if res.StatusCode != http.StatusBadGateway {
				t.Fatalf("invalid asset ID returned %d, want 502", res.StatusCode)
			}
			if res.Header.Get("Cache-Control") != "no-store" {
				t.Fatalf("invalid asset ID 502 leaked Cache-Control=%q", res.Header.Get("Cache-Control"))
			}
		}
	})
}

// FuzzConcurrentCacheAccess fuzzes concurrent serve/get/put/largeEtag operations to catch races and deadlocks.
func FuzzConcurrentCacheAccess(f *testing.F) {
	f.Add([]byte{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15})
	f.Add([]byte{255, 0, 128, 64, 32, 16, 8, 4, 2, 1})

	dir := f.TempDir()
	const numFiles = 6
	manifest := make([]asset, 0, numFiles+1)
	ids := make([]string, 0, numFiles+1)
	payloads := make([][]byte, 0, numFiles+1)

	for i := range numFiles {
		name := fmt.Sprintf("f-%d.txt", i)
		p := bytes.Repeat([]byte{byte('a' + i)}, (i+1)*1024)
		if err := os.WriteFile(filepath.Join(dir, name), p, 0600); err != nil {
			f.Fatal(err)
		}
		manifest = append(manifest, asset{FilePath: name})
		h := sha256.Sum256([]byte(name))
		ids = append(ids, hex.EncodeToString(h[:]))
		payloads = append(payloads, p)
	}
	largeName := "big.bin"
	largePayload := bytes.Repeat([]byte("Z"), maxFileBytes+1024)
	if err := os.WriteFile(filepath.Join(dir, largeName), largePayload, 0600); err != nil {
		f.Fatal(err)
	}
	manifest = append(manifest, asset{FilePath: largeName})
	h := sha256.Sum256([]byte(largeName))
	ids = append(ids, hex.EncodeToString(h[:]))
	payloads = append(payloads, largePayload)

	root, err := os.OpenRoot(dir)
	if err != nil {
		f.Fatal(err)
	}
	f.Cleanup(func() { root.Close() })

	cache, err := newFileCache(root, manifest)
	if err != nil {
		f.Fatal(err)
	}

	f.Fuzz(func(t *testing.T, script []byte) {
		if len(script) == 0 {
			return
		}
		if len(script) > 64 {
			script = script[:64]
		}
		var wg sync.WaitGroup
		const workers = 6
		for wIdx := range workers {
			wg.Add(1)
			go func(worker int) {
				defer wg.Done()
				for i := worker; i < len(script); i += workers {
					b := script[i]
					fileIdx := int(b) % len(ids)
					op := (b >> 4) % 5
					switch op {
					case 0: // GET
						rec := httptest.NewRecorder()
						cache.serve(rec, httptest.NewRequest("GET", "/a", nil), ids[fileIdx])
						if rec.Code != http.StatusOK && rec.Code != http.StatusServiceUnavailable {
							t.Errorf("concurrent GET unexpected status %d", rec.Code)
						}
						if rec.Code == http.StatusOK && !bytes.Equal(rec.Body.Bytes(), payloads[fileIdx]) {
							t.Errorf("concurrent GET body corruption on file %d", fileIdx)
						}
					case 1: // HEAD with multi-range
						req := httptest.NewRequest("HEAD", "/a", nil)
						req.Header.Set("Range", "bytes=0-10, 20-30")
						rec := httptest.NewRecorder()
						cache.serve(rec, req, ids[fileIdx])
						if rec.Body.Len() != 0 {
							t.Errorf("concurrent HEAD returned non-empty body")
						}
					case 2: // Single-range GET
						req := httptest.NewRequest("GET", "/a", nil)
						req.Header.Set("Range", "bytes=0-15")
						rec := httptest.NewRecorder()
						cache.serve(rec, req, ids[fileIdx])
						if rec.Code == http.StatusPartialContent && !bytes.Equal(rec.Body.Bytes(), payloads[fileIdx][:16]) {
							t.Errorf("concurrent Range body corruption")
						}
					case 3: // Direct put/get churn
						key := fmt.Sprintf("synth-%d", b)
						cache.put(&cachedFile{id: key, data: make([]byte, int(b)*16), etag: `"` + key + `"`})
						_ = cache.get(key)
					case 4: // Large etag churn
						key := fmt.Sprintf("large-%d", b)
						cache.putLargeEtag(key, `"`+key+`"`)
						_ = cache.getLargeEtag(key)
					}
				}
			}(wIdx)
		}
		wg.Wait()
	})
}

// FuzzFileCachePutBounds fuzzes fileCache.put with payload sizes spanning 0..maxCacheBytes+4096
// to verify eviction loop termination and nil-safety when an entry exceeds maxCacheBytes.
func FuzzFileCachePutBounds(f *testing.F) {
	f.Add(0, 1024)
	f.Add(maxFileBytes, maxFileBytes)
	f.Add(maxCacheBytes, 1)
	f.Add(maxCacheBytes+1, 0)

	backing := make([]byte, maxCacheBytes+4096)

	f.Fuzz(func(t *testing.T, firstSize, secondSize int) {
		clamp := func(n int) int {
			if n < 0 {
				n = -n
			}
			return n % (len(backing) + 1)
		}
		s1 := clamp(firstSize)
		s2 := clamp(secondSize)

		dir := t.TempDir()
		root, err := os.OpenRoot(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer root.Close()
		c, err := newFileCache(root, nil)
		if err != nil {
			t.Fatal(err)
		}

		c.put(&cachedFile{id: "a", data: backing[:s1], etag: `"a"`})
		c.put(&cachedFile{id: "b", data: backing[:s2], etag: `"b"`})

		c.mu.Lock()
		defer c.mu.Unlock()
		if c.size < 0 || c.size > maxCacheBytes {
			t.Fatalf("cache size %d out of bounds [0, %d]", c.size, maxCacheBytes)
		}
	})
}

// FuzzAssetWriter1xxAndTrailers fuzzes ReverseProxy + assetWriter interactions with
// 1xx informational responses (e.g., 103 Early Hints), announced Trailer headers, and
// multi-value X-Adapter-Asset headers.
func FuzzAssetWriter1xxAndTrailers(f *testing.F) {
	f.Add(true, true, false, false, "X-Upstream-Trailer", "trailer-val")
	f.Add(true, false, true, false, "X-Upstream-Trailer", "trailer-val")
	f.Add(false, false, true, true, "X-Upstream-Trailer", "trailer-val")
	f.Add(false, false, false, true, "", "")

	origLog := log.Writer()
	log.SetOutput(io.Discard)
	f.Cleanup(func() { log.SetOutput(origLog) })

	dir := f.TempDir()
	assetBody := []byte("verified-asset-content")
	if err := os.WriteFile(filepath.Join(dir, "app.js"), assetBody, 0600); err != nil {
		f.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		f.Fatal(err)
	}
	f.Cleanup(func() { root.Close() })

	cache, err := newFileCache(root, []asset{{FilePath: "app.js"}})
	if err != nil {
		f.Fatal(err)
	}
	sum := sha256.Sum256([]byte("app.js"))
	validID := hex.EncodeToString(sum[:])

	type cfg struct {
		send103       bool
		assetIn103    bool
		sendTrailer   bool
		dupEmptyAsset bool
		trailerName   string
		trailerVal    string
	}
	var current atomic.Pointer[cfg]

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c := current.Load()
		if c.send103 {
			w.Header().Add("Link", "</style.css>; rel=preload; as=style")
			if c.assetIn103 {
				w.Header().Set(assetHeader, validID)
			}
			w.WriteHeader(http.StatusEarlyHints)
			w.Header().Del(assetHeader)
		}
		if c.sendTrailer && c.trailerName != "" {
			w.Header().Set("Trailer", c.trailerName)
		}
		w.Header().Set("Content-Type", "application/javascript")
		w.Header().Set("Cache-Control", "public, max-age=3600")
		if c.dupEmptyAsset {
			w.Header().Add(assetHeader, "")
			w.Header().Add(assetHeader, validID)
		} else {
			w.Header().Set(assetHeader, validID)
		}
		w.WriteHeader(http.StatusOK)
		if c.sendTrailer && c.trailerName != "" {
			w.Header().Set(c.trailerName, c.trailerVal)
		}
	}))
	f.Cleanup(upstream.Close)

	target, err := url.Parse(upstream.URL)
	if err != nil {
		f.Fatal(err)
	}
	handler := newProxyHandler(cache, target, 10*time.Second)

	f.Fuzz(func(t *testing.T, send103, assetIn103, sendTrailer, dupEmptyAsset bool, trailerName, trailerVal string) {
		// Ensure trailerName is a valid HTTP header token if non-empty.
		cleanToken := func(s string) string {
			var b strings.Builder
			for i := 0; i < len(s) && b.Len() < 32; i++ {
				ch := s[i]
				if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '-' {
					b.WriteByte(ch)
				}
			}
			return b.String()
		}
		trailerName = cleanToken(trailerName)
		if trailerName != "" {
			trailerName = "X-T-" + trailerName
		}
		trailerVal = cleanToken(trailerVal)

		current.Store(&cfg{
			send103:       send103,
			assetIn103:    assetIn103,
			sendTrailer:   sendTrailer,
			dupEmptyAsset: dupEmptyAsset,
			trailerName:   trailerName,
			trailerVal:    trailerVal,
		})

		req := httptest.NewRequest("GET", "/app.js", nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		res := rec.Result()
		body := rec.Body.Bytes()

		if send103 && assetIn103 {
			// If 103 Early Hints carried X-Adapter-Asset and triggered 502 assetError,
			// the subsequent 200 response MUST NOT append asset bytes onto the 502 error body.
			if bytes.Contains(body, assetBody) && res.StatusCode == http.StatusBadGateway {
				t.Fatalf("double-WriteHeader corruption: 502 error body also contains served asset bytes: %q", body)
			}
		}

		if sendTrailer && trailerName != "" && res.StatusCode == http.StatusOK {
			// A static asset served from middle-cache with Content-Length should not leak
			// upstream Trailer headers from the handoff response.
			if got := res.Header.Get("Trailer"); got != "" {
				t.Fatalf("upstream Trailer=%q leaked onto served asset response (Content-Length=%q)", got, res.Header.Get("Content-Length"))
			}
		}

		if dupEmptyAsset && !assetIn103 {
			// Duplicate X-Adapter-Asset with leading empty value must not silently bypass handoff
			// and return an empty 200 OK instead of serving the asset or failing closed with 502.
			if res.StatusCode == http.StatusOK && len(body) == 0 {
				t.Fatalf("duplicate X-Adapter-Asset ['', %q] bypassed handoff and returned empty 200 OK", validID)
			}
		}
	})
}

// FuzzErrorFreshnessHeaderScrubbing fuzzes whether CDN/proxy freshness headers supplied by
// upstream on an asset handoff survive onto 412/416/502/503 error responses.
func FuzzErrorFreshnessHeaderScrubbing(f *testing.F) {
	f.Add("If-Match", `"wrong"`, "public, max-age=31536000", "max-age=31536000", "Wed, 21 Oct 2035 07:28:00 GMT", "Wed, 21 Oct 2025 07:28:00 GMT", "120", uint8(0))
	f.Add("Range", "bytes=999-1000", "public, max-age=31536000", "max-age=31536000", "Wed, 21 Oct 2035 07:28:00 GMT", "Wed, 21 Oct 2025 07:28:00 GMT", "120", uint8(0))
	f.Add("", "", "public, max-age=31536000", "max-age=31536000", "Wed, 21 Oct 2035 07:28:00 GMT", "Wed, 21 Oct 2025 07:28:00 GMT", "120", uint8(1)) // 502 missing
	f.Add("", "", "public, max-age=31536000", "max-age=31536000", "Wed, 21 Oct 2035 07:28:00 GMT", "Wed, 21 Oct 2025 07:28:00 GMT", "120", uint8(2)) // 503 saturated

	dir := f.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("hello world"), 0600); err != nil {
		f.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		f.Fatal(err)
	}
	f.Cleanup(func() { root.Close() })

	cache, err := newFileCache(root, []asset{{FilePath: "a.txt"}})
	if err != nil {
		f.Fatal(err)
	}
	sum := sha256.Sum256([]byte("a.txt"))
	validID := hex.EncodeToString(sum[:])

	f.Fuzz(func(t *testing.T, condHeader, condVal, cdnCC, surrogateCC, expires, lastMod, age string, mode uint8) {
		r := httptest.NewRequest("GET", "/a.txt", nil)
		switch mode % 3 {
		case 0:
			if condHeader != "If-Match" && condHeader != "Range" {
				condHeader = "If-Match"
				condVal = `"wrong"`
			}
			r.Header.Set(condHeader, condVal)
		}

		w := httptest.NewRecorder()
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		w.Header().Set("ETag", `"v1"`)
		if cdnCC != "" {
			w.Header().Set("CDN-Cache-Control", cdnCC)
		}
		if surrogateCC != "" {
			w.Header().Set("Surrogate-Control", surrogateCC)
		}
		if expires != "" {
			w.Header().Set("Expires", expires)
		}
		if lastMod != "" {
			w.Header().Set("Last-Modified", lastMod)
		}
		if age != "" {
			w.Header().Set("Age", age)
		}

		id := validID
		if mode%3 == 1 {
			id = "missing-asset"
		}
		if mode%3 == 2 {
			// Saturate c.serves temporarily.
			filled := 0
			for filled < cap(cache.serves) {
				select {
				case cache.serves <- struct{}{}:
					filled++
				default:
					goto done
				}
			}
		done:
			defer func() {
				for range filled {
					<-cache.serves
				}
			}()
		}

		cache.serve(w, r, id)
		res := w.Result()
		if res.StatusCode < 400 {
			return
		}
		// Any 4xx/5xx error MUST NOT advertise upstream CDN/cache freshness headers.
		for _, hdr := range []string{"CDN-Cache-Control", "Surrogate-Control", "Expires", "Last-Modified", "Age"} {
			if got := res.Header.Get(hdr); got != "" {
				t.Fatalf("error status %d retained upstream freshness header %s=%q", res.StatusCode, hdr, got)
			}
		}
	})
}

func TestSuffixZeroAndEmptyFileRanges(t *testing.T) {
	dir := t.TempDir()
	payload := []byte("0123456789")
	if err := os.WriteFile(filepath.Join(dir, "ten.txt"), payload, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "empty.txt"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { root.Close() })

	c, err := newFileCache(root, []asset{{FilePath: "ten.txt"}, {FilePath: "empty.txt"}})
	if err != nil {
		t.Fatal(err)
	}
	sumOf := func(name string) string {
		h := sha256.Sum256([]byte(name))
		return hex.EncodeToString(h[:])
	}
	tenID := sumOf("ten.txt")
	emptyID := sumOf("empty.txt")

	for _, tc := range []struct {
		name        string
		id          string
		rangeHdr    string
		ifMatch     string
		ifRange     string
		wantStatus  int
		wantCR      string
		wantBody    string
		wantNoStore bool
	}{
		{"suffix-0 non-empty", tenID, "bytes=-0", "", "", http.StatusRequestedRangeNotSatisfiable, "bytes */10", "", true},
		{"suffix-00 non-empty", tenID, "bytes=-00", "", "", http.StatusRequestedRangeNotSatisfiable, "bytes */10", "", true},
		{"mixed valid and suffix-0", tenID, "bytes=0-3, -0", "", "", http.StatusPartialContent, "bytes 0-3/10", "0123", false},
		{"suffix-0 with failing If-Range", tenID, "bytes=-0", "", `"other"`, http.StatusOK, "", "0123456789", false},
		{"suffix-0 with failing If-Match", tenID, "bytes=-0", `"wrong"`, "", http.StatusPreconditionFailed, "", "", true},
		{"suffix-0 empty file", emptyID, "bytes=-0", "", "", http.StatusOK, "", "", false},
		{"suffix-5 empty file", emptyID, "bytes=-5", "", "", http.StatusOK, "", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest("GET", "/asset", nil)
			req.Header.Set("Range", tc.rangeHdr)
			if tc.ifMatch != "" {
				req.Header.Set("If-Match", tc.ifMatch)
			}
			if tc.ifRange != "" {
				req.Header.Set("If-Range", tc.ifRange)
			}
			rec := httptest.NewRecorder()
			rec.Header().Set("ETag", `"v1"`)
			rec.Header().Set("Content-Type", "text/plain")
			rec.Header().Set("Cache-Control", "public, max-age=3600")
			c.serve(rec, req, tc.id)

			res := rec.Result()
			if res.StatusCode != tc.wantStatus {
				t.Fatalf("status = %d, want %d (Content-Range=%q)", res.StatusCode, tc.wantStatus, res.Header.Get("Content-Range"))
			}
			if tc.wantCR != "" && res.Header.Get("Content-Range") != tc.wantCR {
				t.Fatalf("Content-Range = %q, want %q", res.Header.Get("Content-Range"), tc.wantCR)
			}
			if tc.wantStatus < 400 && rec.Body.String() != tc.wantBody {
				t.Fatalf("body = %q, want %q", rec.Body.String(), tc.wantBody)
			}
			if tc.wantNoStore && res.Header.Get("Cache-Control") != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", res.Header.Get("Cache-Control"))
			}
		})
	}
}

func TestServeUntilStoppedNoLeakOnEarlyError(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ln.Close() // Force immediate non-ErrServerClosed return from server.Serve.

	before := runtime.NumGoroutine()
	srv := &http.Server{Handler: http.NewServeMux()}
	// Context intentionally never canceled to verify serveDone unblocks shutdown goroutine.
	if err := serveUntilStopped(context.Background(), srv, ln); err == nil {
		t.Fatal("expected error from closed listener")
	}
	deadline := time.Now().Add(time.Second)
	for runtime.NumGoroutine() > before && time.Now().Before(deadline) {
		runtime.Gosched()
		time.Sleep(5 * time.Millisecond)
	}
	if after := runtime.NumGoroutine(); after > before {
		t.Fatalf("goroutine leak: before=%d after=%d", before, after)
	}
}
