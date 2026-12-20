// The middle cache stores build-file bytes only. Every request first visits the pool's
// routing/middleware boundary, including cache hits and conditional requests.
package main

import (
	"bytes"
	"container/list"
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/textproto"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const assetHeader = "X-Adapter-Asset"
const requestHeader = "X-Adapter-Middle-Cache"
const maxCacheBytes = 64 << 20
const maxFileBytes = 1 << 20
const maxEntries = 4096
const defaultUpstreamKeepAlive = 75 * time.Second
const upstreamIdleConnMargin = 15 * time.Second
const defaultAssetWriteTimeout = 30 * time.Second

type asset struct {
	FilePath  string `json:"filePath"`
	Prerender bool   `json:"prerender"`
	Status    int    `json:"status"`
}

type cachedFile struct {
	id   string
	data []byte
	etag string
}

type cachedEtag struct {
	id   string
	etag string
}

type fileCache struct {
	root          *os.Root
	assets        map[string]string
	mu            sync.Mutex
	entries       map[string]*list.Element
	lru           *list.List
	size          int
	largeEtags    map[string]*list.Element
	largeEtagsLRU *list.List
	// Bound cold-read buffers and hashing work. Saturation falls back to streaming disk.
	reads        chan struct{}
	serves       chan struct{}
	writeTimeout time.Duration
}

func newFileCache(root *os.Root, manifest []asset) (*fileCache, error) {
	c := &fileCache{
		root:          root,
		assets:        map[string]string{},
		entries:       map[string]*list.Element{},
		lru:           list.New(),
		largeEtags:    map[string]*list.Element{},
		largeEtagsLRU: list.New(),
		reads:         make(chan struct{}, 4),
		serves:        make(chan struct{}, 64),
		writeTimeout:  defaultAssetWriteTimeout,
	}
	for _, a := range manifest {
		if a.Prerender || (a.Status != 0 && a.Status != 200) {
			continue
		}
		// OpenRoot enforces containment, including symlinks. Validate the inventory at boot
		// so readiness cannot promote an image whose asset corpus is missing.
		f, err := root.Open(a.FilePath)
		if err != nil {
			return nil, fmt.Errorf("asset inventory: %w", err)
		}
		info, err := f.Stat()
		f.Close()
		if err != nil {
			return nil, err
		}
		if !info.Mode().IsRegular() {
			return nil, errors.New("asset is not a regular file")
		}
		h := sha256.Sum256([]byte(a.FilePath))
		c.assets[hex.EncodeToString(h[:])] = a.FilePath
	}
	return c, nil
}

func (c *fileCache) get(id string) *cachedFile {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e := c.entries[id]; e != nil {
		c.lru.MoveToFront(e)
		return e.Value.(*cachedFile)
	}
	return nil
}

func (c *fileCache) put(f *cachedFile) {
	if f == nil || len(f.data) > maxCacheBytes {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries[f.id] != nil {
		return
	}
	for c.size+len(f.data) > maxCacheBytes || c.lru.Len() >= maxEntries {
		e := c.lru.Back()
		if e == nil {
			break
		}
		delete(c.entries, e.Value.(*cachedFile).id)
		c.size -= len(e.Value.(*cachedFile).data)
		c.lru.Remove(e)
	}
	c.entries[f.id] = c.lru.PushFront(f)
	c.size += len(f.data)
}

func (c *fileCache) getLargeEtag(id string) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e := c.largeEtags[id]; e != nil {
		c.largeEtagsLRU.MoveToFront(e)
		return e.Value.(*cachedEtag).etag
	}
	return ""
}

func (c *fileCache) putLargeEtag(id, etag string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.largeEtags[id] != nil {
		return
	}
	for c.largeEtagsLRU.Len() >= maxEntries {
		e := c.largeEtagsLRU.Back()
		if e == nil {
			break
		}
		delete(c.largeEtags, e.Value.(*cachedEtag).id)
		c.largeEtagsLRU.Remove(e)
	}
	c.largeEtags[id] = c.largeEtagsLRU.PushFront(&cachedEtag{id: id, etag: etag})
}

// progressDeadlineWriter scopes per-write progress deadlines strictly to static asset
// serves so slowloris readers cannot wedge c.serves slots, without setting a server-wide
// WriteTimeout that would break SSE streams or WebSockets. Intentionally omits
// io.ReaderFrom so large transfers write in bounded chunks and refresh the deadline on
// forward progress.
type progressDeadlineWriter struct {
	http.ResponseWriter
	rc      *http.ResponseController
	timeout time.Duration
}

func (w *progressDeadlineWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func (w *progressDeadlineWriter) setDeadline() {
	if w.timeout > 0 {
		_ = w.rc.SetWriteDeadline(time.Now().Add(w.timeout))
	}
}

func (w *progressDeadlineWriter) WriteHeader(status int) {
	// ServeContent can turn a successful handoff into a 412 or 416 after
	// Node has supplied the asset's freshness policy. Preserve Content-Range
	// for 416, but never advertise the asset's lifetime on the error.
	if status >= 400 {
		clearErrorHeaders(w.Header())
		w.Header().Set("Cache-Control", "no-store")
	}
	w.setDeadline()
	w.ResponseWriter.WriteHeader(status)
}

func (w *progressDeadlineWriter) Write(p []byte) (int, error) {
	if w.timeout <= 0 || len(p) == 0 {
		return w.ResponseWriter.Write(p)
	}
	const chunkSize = 32 * 1024
	total := 0
	for len(p) > 0 {
		n := min(len(p), chunkSize)
		w.setDeadline()
		written, err := w.ResponseWriter.Write(p[:n])
		total += written
		if err != nil {
			return total, err
		}
		p = p[n:]
	}
	return total, nil
}

func (c *fileCache) serve(w http.ResponseWriter, r *http.Request, id string) {
	// Slow clients can retain evicted byte slices. Bound those references and open files
	// as well as the LRU itself; otherwise cache eviction does not bound resident memory.
	select {
	case c.serves <- struct{}{}:
		defer func() { <-c.serves }()
	default:
		clearErrorHeaders(w.Header())
		w.Header().Set("Cache-Control", "no-store")
		http.Error(w, "Asset capacity exhausted", http.StatusServiceUnavailable)
		return
	}
	rc := http.NewResponseController(w)
	target := &progressDeadlineWriter{ResponseWriter: w, rc: rc, timeout: c.writeTimeout}
	if c.writeTimeout > 0 {
		defer func() {
			target.setDeadline()
			_ = rc.Flush()
			// Clear the write deadline before returning so subsequent keep-alive
			// requests on this connection (SSE, WebSockets) do not inherit it.
			_ = rc.SetWriteDeadline(time.Time{})
		}()
	}
	name, ok := c.assets[id]
	if !ok {
		assetError(target)
		return
	}
	if hit := c.get(id); hit != nil {
		serveContent(target, r, bytes.NewReader(hit.data), hit.etag)
		return
	}
	f, err := c.root.Open(name)
	if err != nil {
		assetError(target)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		assetError(target)
		return
	}
	if info.Size() > maxFileBytes {
		// Immutable build assets >1 MiB are streamed from disk, so cache their computed
		// ETag separately to avoid re-hashing on every HEAD/If-None-Match/Range request
		// or dropping validators when c.reads is saturated.
		if etag := c.getLargeEtag(id); etag != "" {
			serveContent(target, r, f, etag)
			return
		}
	}
	select {
	case c.reads <- struct{}{}:
		// Release admission before serving a slow client, so disk work has a bounded
		// concurrency independent of download duration.
		h := sha1.New()
		var data []byte
		if info.Size() <= maxFileBytes {
			data, err = io.ReadAll(io.LimitReader(f, maxFileBytes+1))
			if err == nil && len(data) <= maxFileBytes {
				_, err = h.Write(data)
			} else if err == nil {
				err = errors.New("asset changed size")
			}
		} else {
			_, err = io.Copy(h, f)
		}
		<-c.reads
		if err == nil {
			etag := `"` + base64.RawURLEncoding.EncodeToString(h.Sum(nil)) + `"`
			if data != nil {
				c.put(&cachedFile{id: id, data: data, etag: etag})
				serveContent(target, r, bytes.NewReader(data), etag)
				return
			}
			c.putLargeEtag(id, etag)
			if _, err = f.Seek(0, io.SeekStart); err == nil {
				serveContent(target, r, f, etag)
				return
			}
		}
		// A failed cache fill is a disk miss, never a skipped authorization decision.
		if _, err = f.Seek(0, io.SeekStart); err != nil {
			assetError(target)
			return
		}
	default:
	}
	serveContent(target, r, f, "")
}

// normalizeUnsatisfiableSuffixRanges rewrites suffix-byte-range-specs that are
// unsatisfiable per RFC 9110 §14.1.2 (suffix-length 0 on any representation, or
// any suffix range on a 0-byte representation) into an unsatisfiable open-ended
// range (`math.MaxInt64-`). Go's stdlib http.ServeContent otherwise turns them
// into invalid 206 responses with Content-Range: bytes N-(N-1)/N (e.g. bytes 0--1/0).
func normalizeUnsatisfiableSuffixRanges(raw string, content io.ReadSeeker) (string, bool) {
	const prefix = "bytes="
	if !strings.HasPrefix(raw, prefix) {
		return raw, false
	}
	parts := strings.Split(raw[len(prefix):], ",")
	var (
		changed    bool
		checkedLen bool
		isEmpty    bool
	)
	const unsatisfiableRange = "9223372036854775807-" // math.MaxInt64
	for idx, part := range parts {
		ra := textproto.TrimString(part)
		if ra == "" {
			continue
		}
		start, end, ok := strings.Cut(ra, "-")
		if !ok {
			continue
		}
		start, end = textproto.TrimString(start), textproto.TrimString(end)
		if start != "" || end == "" || end[0] == '-' {
			continue
		}
		i, err := strconv.ParseInt(end, 10, 64)
		if err != nil || i < 0 {
			continue
		}
		if i == 0 {
			parts[idx] = unsatisfiableRange
			changed = true
			continue
		}
		if !checkedLen {
			checkedLen = true
			if size, seekErr := content.Seek(0, io.SeekEnd); seekErr == nil {
				isEmpty = size == 0
				_, _ = content.Seek(0, io.SeekStart)
			}
		}
		if isEmpty {
			parts[idx] = unsatisfiableRange
			changed = true
		}
	}
	if !changed {
		return raw, false
	}
	return prefix + strings.Join(parts, ","), true
}

func serveContent(w http.ResponseWriter, r *http.Request, content io.ReadSeeker, etag string) {
	w.Header().Del("Content-Length")
	w.Header().Del("Trailer")
	if w.Header().Get("ETag") == "" && etag != "" {
		w.Header().Set("ETag", etag)
	}
	if rawRange := r.Header.Get("Range"); rawRange != "" {
		if norm, changed := normalizeUnsatisfiableSuffixRanges(rawRange, content); changed {
			r2 := *r
			r2.Header = r.Header.Clone()
			r2.Header.Set("Range", norm)
			r = &r2
		}
	}
	// A zero modtime avoids inventing a Last-Modified validator from OCI layer timestamps.
	// ServeContent implements HEAD, Range and HTTP preconditions after middleware ran.
	http.ServeContent(w, r, "", time.Time{}, content)
}

func clearErrorHeaders(h http.Header) {
	h.Del("Content-Length")
	h.Del("Content-Encoding")
	h.Del("Cache-Tag")
	h.Del("X-Next-Cache-Tags")
	h.Del("ETag")
	h.Del("CDN-Cache-Control")
	h.Del("Cloudflare-CDN-Cache-Control")
	h.Del("Surrogate-Control")
	h.Del("Expires")
	h.Del("Last-Modified")
	h.Del("Age")
	h.Del("Trailer")
}

func assetError(w http.ResponseWriter) {
	clearErrorHeaders(w.Header())
	w.Header().Set("Cache-Control", "no-store")
	http.Error(w, "Asset unavailable", http.StatusBadGateway)
}

func proxyError(w http.ResponseWriter, r *http.Request, err error) {
	if !errors.Is(err, context.Canceled) || r.Context().Err() == nil {
		log.Printf("middle cache upstream error method=%q path=%q: %v", r.Method, r.URL.Path, err)
	}
	clearErrorHeaders(w.Header())
	w.Header().Set("Cache-Control", "no-store")
	http.Error(w, "Bad Gateway", http.StatusBadGateway)
}

// Keep Go's upstream idle timeout strictly below Node's keepAliveTimeout (default 75s,
// configurable via ADAPTER_K8S_KEEP_ALIVE_TIMEOUT_MS) so the sidecar closes idle
// loopback sockets first instead of racing Node's close and surfacing intermittent 502s.
func upstreamIdleConnTimeout(env string) time.Duration {
	keepAlive := defaultUpstreamKeepAlive
	if ms, err := strconv.ParseInt(strings.TrimSpace(env), 10, 64); err == nil && ms > 0 && ms <= 86_400_000 {
		keepAlive = time.Duration(ms) * time.Millisecond
	}
	if keepAlive > upstreamIdleConnMargin+5*time.Second {
		return keepAlive - upstreamIdleConnMargin
	}
	if d := keepAlive / 2; d > 0 {
		return d
	}
	return time.Millisecond
}

// Intercept only an empty, pool-authorized response. All other responses retain Go's
// ReverseProxy streaming and WebSocket support, including cancellation on disconnect.
type assetWriter struct {
	http.ResponseWriter
	request       *http.Request
	cache         *fileCache
	handled       bool
	discardHeader http.Header
}

func (w *assetWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }
func (w *assetWriter) Header() http.Header {
	if w.handled {
		if w.discardHeader == nil {
			w.discardHeader = make(http.Header)
		}
		return w.discardHeader
	}
	return w.ResponseWriter.Header()
}
func (w *assetWriter) WriteHeader(status int) {
	if w.handled {
		return
	}
	vals := w.ResponseWriter.Header().Values(assetHeader)
	w.ResponseWriter.Header().Del(assetHeader)
	w.ResponseWriter.Header().Del(requestHeader)
	if len(vals) > 0 {
		w.handled = true
		if len(vals) != 1 || vals[0] == "" || status != 200 || (w.request.Method != "GET" && w.request.Method != "HEAD") {
			assetError(w.ResponseWriter)
			return
		}
		w.cache.serve(w.ResponseWriter, w.request, vals[0])
		return
	}
	w.ResponseWriter.WriteHeader(status)
}
func (w *assetWriter) Write(b []byte) (int, error) {
	if w.handled {
		return len(b), nil
	}
	return w.ResponseWriter.Write(b)
}

func proxyHandler(cache *fileCache, target *url.URL) http.Handler {
	return newProxyHandler(cache, target, upstreamIdleConnTimeout(os.Getenv("ADAPTER_K8S_KEEP_ALIVE_TIMEOUT_MS")))
}

func newProxyHandler(cache *fileCache, target *url.URL, idleConnTimeout time.Duration) http.Handler {
	proxy := &httputil.ReverseProxy{
		Rewrite: func(p *httputil.ProxyRequest) {
			p.Out.URL.Scheme = target.Scheme
			p.Out.URL.Host = target.Host
			p.Out.URL.RawQuery = p.In.URL.RawQuery
			// Preserve the exact target, Host and forwarding witnesses authenticated by
			// ext_proc. ReverseProxy normally drops Forwarded/X-Forwarded-* in Rewrite.
			for _, h := range []string{"Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto"} {
				if values, ok := p.In.Header[h]; ok {
					p.Out.Header[h] = append([]string(nil), values...)
				}
			}
			p.Out.Header.Del(assetHeader)
			p.Out.Header.Set(requestHeader, "1")
		},
		ModifyResponse: func(res *http.Response) error {
			// When upstream authorizes an asset handoff, clear announced trailers so
			// ReverseProxy does not add a Trailer header or mutate response headers
			// after middle-cache serves the static asset with Content-Length.
			if len(res.Header.Values(assetHeader)) > 0 {
				res.Trailer = nil
			}
			return nil
		},
		Transport:     &http.Transport{Proxy: nil, DisableCompression: true, MaxIdleConnsPerHost: 64, IdleConnTimeout: idleConnTimeout},
		FlushInterval: -1,
		ErrorHandler:  proxyError,
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Scheme != "" || !strings.HasPrefix(r.RequestURI, "/") {
			w.Header().Set("Cache-Control", "no-store")
			http.Error(w, "Bad Request", http.StatusBadRequest)
			return
		}
		proxy.ServeHTTP(&assetWriter{ResponseWriter: w, request: r, cache: cache}, r)
	})
}

// Shutdown must outlive Listen's return. It also must wait for upgraded connections:
// http.Server.Shutdown deliberately does not wait for hijacked WebSockets.
func serveUntilStopped(ctx context.Context, server *http.Server, listener net.Listener) error {
	var active sync.WaitGroup
	handler := server.Handler
	server.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		active.Add(1)
		defer active.Done()
		handler.ServeHTTP(w, r)
	})
	serveDone := make(chan struct{})
	drained := make(chan struct{})
	go func() {
		defer close(drained)
		select {
		case <-ctx.Done():
		case <-serveDone:
			return
		}
		drain, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		if err := server.Shutdown(drain); err != nil {
			server.Close()
		}
		finished := make(chan struct{})
		go func() { active.Wait(); close(finished) }()
		select {
		case <-finished:
		case <-drain.Done():
		}
	}()
	err := server.Serve(listener)
	close(serveDone)
	if err != http.ErrServerClosed {
		<-drained
		return err
	}
	<-drained
	return nil
}

func main() {
	root, err := os.OpenRoot("/app")
	if err != nil {
		log.Fatal(err)
	}
	defer root.Close()
	data, err := root.ReadFile("config/static-assets.json")
	if err != nil {
		log.Fatal(err)
	}
	var manifest []asset
	if err = json.Unmarshal(data, &manifest); err != nil {
		log.Fatal(err)
	}
	cache, err := newFileCache(root, manifest)
	if err != nil {
		log.Fatal(err)
	}
	target, _ := url.Parse("http://127.0.0.1:3001")
	listenAddress := os.Getenv("MIDDLE_CACHE_LISTEN_ADDRESS")
	if listenAddress == "" {
		listenAddress = ":3000"
	}
	server := &http.Server{Addr: listenAddress, Handler: proxyHandler(cache, target), ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 90 * time.Second, MaxHeaderBytes: 1 << 20}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	listener, err := net.Listen("tcp", server.Addr)
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("middle cache listening on %s", listenAddress)
	if err := serveUntilStopped(ctx, server, listener); err != nil {
		log.Fatal(err)
	}
}
