package main

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"errors"
	"golang.org/x/net/html"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/andybalholm/brotli"
)

var articlePage = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Test Article Title</title></head><body>
<nav><a href="/">Home</a><a href="/about">About</a></nav>
<article><h1>Test Article Title</h1>
<p>` + strings.Repeat("This is a paragraph of real article text that should be kept. ", 12) + `</p>
<p><img src="/img/photo.jpg" srcset="/img/a.jpg 1x, img/b.jpg 2x" onerror="alert(1)">
<a href="../other/page.html">a relative link</a> and <a href="javascript:alert(1)">js</a></p>
<p>` + strings.Repeat("Another paragraph with enough words to look like content. ", 12) + `</p>
<script>alert("x")</script>
</article><footer>footer junk</footer></body></html>`

func testConfig() config {
	return config{
		maxBytes:         1 << 20,
		timeout:          5 * time.Second,
		maxRedirects:     5,
		firecrawlTimeout: 5 * time.Second,
		minTextChars:     200,
		maxConcurrent:    2,
		allowPrivate:     true,
	}
}

func get(t *testing.T, h http.Handler, target string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/extract?url="+url.QueryEscape(target), nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestDirectExtraction(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/start", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/posts/article", http.StatusFound)
	})
	mux.HandleFunc("/posts/article", func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.Header.Get("User-Agent"), "Mozilla/5.0") ||
			!strings.Contains(r.Header.Get("Accept"), "text/html") {
			http.Error(w, "bot", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Encoding", "gzip")
		gz := gzip.NewWriter(w)
		_, _ = gz.Write([]byte(articlePage))
		_ = gz.Close()
	})
	upstream := httptest.NewServer(mux)
	defer upstream.Close()

	rec := get(t, newExtractor(testConfig()).routes(), upstream.URL+"/start")
	if rec.Code != 200 {
		t.Fatalf("status %d: %s", rec.Code, rec.Body)
	}
	body := rec.Body.String()
	for _, want := range []string{
		`<meta charset="utf-8">`,
		`<title>Test Article Title</title>`,
		`<article>`,
		`src="` + upstream.URL + `/img/photo.jpg"`,
		upstream.URL + `/posts/img/b.jpg 2x`,
		`href="` + upstream.URL + `/other/page.html"`,
		"real article text",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("missing %q in output:\n%s", want, body)
		}
	}
	for _, bad := range []string{"<script", "onerror", "javascript:", "footer junk"} {
		if strings.Contains(body, bad) {
			t.Errorf("output still contains %q", bad)
		}
	}
	if got := rec.Header().Get("X-Extractor-Source"); got != "direct" {
		t.Errorf("source = %q", got)
	}
}

func TestErrors(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/pdf", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/pdf")
		_, _ = w.Write([]byte("%PDF-1.4"))
	})
	mux.HandleFunc("/short", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte("<html><body><p>Subscribe to read.</p></body></html>"))
	})
	mux.HandleFunc("/gone", func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "nope", http.StatusNotFound)
	})
	mux.HandleFunc("/big", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write(bytes.Repeat([]byte("<p>x</p>"), 300000))
	})
	mux.HandleFunc("/loop", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/loop", http.StatusFound)
	})
	upstream := httptest.NewServer(mux)
	defer upstream.Close()
	h := newExtractor(testConfig()).routes()

	cases := []struct {
		url  string
		code int
	}{
		{"", 400},
		{"ftp://example.com/x", 400},
		{"https://user:pw@example.com/", 400},
		{"not a url", 400},
		{upstream.URL + "/pdf", 422},
		{upstream.URL + "/short", 422},
		{upstream.URL + "/big", 422},
		{upstream.URL + "/gone", 502},
		{upstream.URL + "/loop", 502},
	}
	for _, c := range cases {
		if rec := get(t, h, c.url); rec.Code != c.code {
			t.Errorf("%q: status %d, want %d (%s)", c.url, rec.Code, c.code, strings.TrimSpace(rec.Body.String()))
		}
	}
}

func TestBlocksPrivateTargets(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(articlePage))
	}))
	defer upstream.Close()
	cfg := testConfig()
	cfg.allowPrivate = false
	h := newExtractor(cfg).routes()
	for _, u := range []string{
		upstream.URL + "/",
		"http://localhost:1/",
		"http://[::1]/",
		"http://169.254.169.254/latest/meta-data",
		"http://100.100.100.100/",
		"http://10.0.0.1/",
	} {
		if rec := get(t, h, u); rec.Code != 403 {
			t.Errorf("%s: status %d, want 403", u, rec.Code)
		}
	}
}

func TestBlockedAddr(t *testing.T) {
	for addr, blocked := range map[string]bool{
		"8.8.8.8": false, "2606:4700::1111": false,
		"127.0.0.1": true, "10.1.2.3": true, "172.16.0.1": true, "192.168.1.1": true,
		"100.64.0.1": true, "169.254.169.254": true, "::1": true, "fd7a:115c:a1e0::1": true,
		"::ffff:127.0.0.1": true, "0.0.0.0": true, "224.0.0.1": true,
	} {
		if got := isBlockedAddr(netip.MustParseAddr(addr)); got != blocked {
			t.Errorf("%s: blocked=%v want %v", addr, got, blocked)
		}
	}
}

func TestDecodeBody(t *testing.T) {
	var br bytes.Buffer
	w := brotli.NewWriter(&br)
	_, _ = w.Write([]byte("hello brotli"))
	_ = w.Close()
	got, err := decodeBody(&br, "br", 1<<10)
	if err != nil || string(got) != "hello brotli" {
		t.Fatalf("br: %q %v", got, err)
	}
	// gzip bomb: tiny compressed, huge decoded
	var gz bytes.Buffer
	gw := gzip.NewWriter(&gz)
	_, _ = gw.Write(bytes.Repeat([]byte("a"), 1<<20))
	_ = gw.Close()
	if _, err := decodeBody(&gz, "gzip", 1<<10); err == nil {
		t.Fatal("expected size limit error")
	}
}

func TestFirecrawlPrimaryAndFallback(t *testing.T) {
	var direct, fc int
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		direct++
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(articlePage))
	}))
	defer upstream.Close()

	quota := false
	firecrawl := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fc++
		if r.URL.Path != "/v2/scrape" || r.Header.Get("Authorization") != "Bearer k" {
			http.Error(w, "bad request", 400)
			return
		}
		if quota {
			w.WriteHeader(http.StatusPaymentRequired)
			_, _ = w.Write([]byte(`{"success":false,"error":"Insufficient credits"}`))
			return
		}
		var req struct {
			URL     string   `json:"url"`
			Formats []string `json:"formats"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		resp := map[string]any{"success": true, "data": map[string]any{
			"rawHtml": articlePage,
			"metadata": map[string]any{
				"sourceURL": req.URL, "url": "https://example.com/final/article",
				"statusCode": 200, "contentType": "text/html; charset=utf-8",
			},
		}}
		_ = json.NewEncoder(w).Encode(resp)
	}))
	defer firecrawl.Close()

	cfg := testConfig()
	cfg.firecrawlKey = "k"
	cfg.firecrawlURL = firecrawl.URL
	h := newExtractor(cfg).routes()

	rec := get(t, h, upstream.URL+"/a")
	if rec.Code != 200 || rec.Header().Get("X-Extractor-Source") != "firecrawl" {
		t.Fatalf("firecrawl path: %d %s", rec.Code, rec.Header().Get("X-Extractor-Source"))
	}
	// URLs resolve against Firecrawl's reported final URL.
	if !strings.Contains(rec.Body.String(), `src="https://example.com/img/photo.jpg"`) {
		t.Errorf("images not resolved against final url:\n%s", rec.Body)
	}
	if direct != 0 {
		t.Errorf("direct fetch should not run when firecrawl succeeds")
	}

	quota = true
	rec = get(t, h, upstream.URL+"/b")
	if rec.Code != 200 || rec.Header().Get("X-Extractor-Source") != "direct" {
		t.Fatalf("fallback path: %d %s %s", rec.Code, rec.Header().Get("X-Extractor-Source"), rec.Body)
	}
	if direct != 1 {
		t.Errorf("direct = %d", direct)
	}
}

func TestCache(t *testing.T) {
	hits := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits++
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, articlePage)
	}))
	defer upstream.Close()
	cfg := testConfig()
	cfg.cacheDir = t.TempDir()
	cfg.cacheTTL = time.Hour
	h := newExtractor(cfg).routes()
	first := get(t, h, upstream.URL+"/c")
	second := get(t, h, upstream.URL+"/c")
	if first.Code != 200 || second.Code != 200 || hits != 1 {
		t.Fatalf("codes %d %d, upstream hits %d", first.Code, second.Code, hits)
	}
	if second.Header().Get("X-Extractor-Source") != "cache" || first.Body.String() != second.Body.String() {
		t.Error("second response not served from cache")
	}
}

func TestHealthz(t *testing.T) {
	rec := httptest.NewRecorder()
	newExtractor(testConfig()).routes().ServeHTTP(rec, httptest.NewRequest("GET", "/healthz", nil))
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != "ok" {
		t.Fatalf("%d %q", rec.Code, rec.Body)
	}
}

// The dial-time guard must hold even when the pre-resolution check is skipped
// (DNS rebinding, or a public URL that redirects to an internal one).
func TestDialGuard(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(articlePage))
	}))
	defer upstream.Close()
	cfg := testConfig()
	cfg.allowPrivate = false
	x := newExtractor(cfg)
	u, _ := url.Parse(upstream.URL + "/")
	_, err := x.fetchDirect(t.Context(), u)
	var e *apiError
	if !errors.As(err, &e) || e.status != 403 {
		t.Fatalf("expected 403 from dial guard, got %v", err)
	}
}

func TestInlineImages(t *testing.T) {
	big := image.NewRGBA(image.Rect(0, 0, 2400, 1200))
	for i := range big.Pix {
		big.Pix[i] = 0xff
	}
	var pngBody bytes.Buffer
	_ = png.Encode(&pngBody, big)

	page := `<!doctype html><html><head><title>Pics</title></head><body><article>
<p>` + strings.Repeat("Words about the photo that follows in this article. ", 12) + `</p>
<picture><source srcset="/img/big.webp" type="image/webp"><img src="/img/big.png" alt="a big photo"></picture>
<p><img src="/img/missing.png" alt="lost chart"></p>
<p><img src="/img/pixel.png" alt=""></p>
<p>` + strings.Repeat("More words so readability keeps the article body. ", 12) + `</p>
</article></body></html>`

	pixel := image.NewRGBA(image.Rect(0, 0, 1, 1))
	var pixelBody bytes.Buffer
	_ = png.Encode(&pixelBody, pixel)

	mux := http.NewServeMux()
	mux.HandleFunc("/post", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, page)
	})
	mux.HandleFunc("/img/big.png", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Referer") == "" {
			http.Error(w, "hotlink", 403)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(pngBody.Bytes())
	})
	mux.HandleFunc("/img/pixel.png", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write(pixelBody.Bytes())
	})
	upstream := httptest.NewServer(mux)
	defer upstream.Close()

	cfg := testConfig()
	cfg.inlineImages = true
	cfg.imageMaxDim = 600
	cfg.imageQuality = 70
	cfg.imageMaxCount = 10
	cfg.imageBudget = 1 << 20
	cfg.imageTimeout = 5 * time.Second
	rec := get(t, newExtractor(cfg).routes(), upstream.URL+"/post")
	if rec.Code != 200 {
		t.Fatalf("status %d: %s", rec.Code, rec.Body)
	}
	body := rec.Body.String()
	i := strings.Index(body, `src="data:image/jpeg;base64,`)
	if i < 0 {
		t.Fatalf("big image not inlined:\n%.2000s", body)
	}
	b64 := body[i+len(`src="data:image/jpeg;base64,`):]
	b64 = b64[:strings.IndexByte(b64, '"')]
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		t.Fatal(err)
	}
	cfgImg, _, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil || cfgImg.Width != 600 || cfgImg.Height != 300 {
		t.Fatalf("scaled image %dx%d err=%v", cfgImg.Width, cfgImg.Height, err)
	}
	if strings.Contains(body, "<source") || strings.Contains(body, upstream.URL+"/img/") {
		t.Errorf("remote image references left behind")
	}
	if !strings.Contains(body, "[lost chart]") {
		t.Errorf("failed image should leave its alt text")
	}
	if strings.Count(body, "<img") != 1 {
		t.Errorf("expected exactly one img, got %d", strings.Count(body, "<img"))
	}
}

func TestPickImageSource(t *testing.T) {
	doc, _ := html.Parse(strings.NewReader(
		`<img src="s.jpg" srcset="a.jpg 400w, b.jpg 1200w, c.jpg 2400w">` +
			`<img src="data:image/gif;base64,R0lGOD" data-src="lazy.jpg">` +
			`<img srcset="x1.jpg 1x, x2.jpg 2x">`))
	var imgs []*html.Node
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if n.Type == html.ElementNode && n.Data == "img" {
			imgs = append(imgs, n)
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(doc)
	for i, want := range []string{"b.jpg", "lazy.jpg", "x2.jpg"} {
		if got := pickImageSource(imgs[i], 1200); got != want {
			t.Errorf("img %d: got %q want %q", i, got, want)
		}
	}
}
