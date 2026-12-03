package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"html/template"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	readability "codeberg.org/readeck/go-readability/v2"
	"golang.org/x/net/html"
	"golang.org/x/net/html/charset"
)

// Bump when the output format changes so stale cached documents are ignored.
const cacheVersion = "v2|"

type extractor struct {
	cfg       config
	direct    *http.Client
	firecrawl *http.Client
	cache     *diskCache
	sem       chan struct{}
}

func newExtractor(cfg config) *extractor {
	x := &extractor{
		cfg:       cfg,
		firecrawl: &http.Client{Timeout: cfg.firecrawlTimeout + 5*time.Second},
		cache:     newDiskCache(cfg.cacheDir, cfg.cacheTTL),
		sem:       make(chan struct{}, max(cfg.maxConcurrent, 1)),
	}
	x.direct = x.newDirectClient()
	return x
}

func (x *extractor) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = w.Write([]byte("ok\n"))
	})
	mux.HandleFunc("GET /extract", x.handleExtract)
	return mux
}

func writeError(w http.ResponseWriter, e *apiError) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(e.status)
	_, _ = w.Write([]byte(e.msg + "\n"))
}

func (x *extractor) handleExtract(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	target, apiErr := validateTarget(r.URL.Query().Get("url"))
	if apiErr != nil {
		writeError(w, apiErr)
		return
	}

	key := cacheVersion + target.String()
	if doc, ok := x.cache.get(key); ok {
		slog.Info("extract", "url", target.String(), "source", "cache", "ms", time.Since(start).Milliseconds())
		writeDoc(w, doc, "cache")
		return
	}

	select {
	case x.sem <- struct{}{}:
		defer func() { <-x.sem }()
	case <-r.Context().Done():
		return
	}

	doc, source, err := x.extract(r.Context(), target)
	if err != nil {
		var e *apiError
		if !errors.As(err, &e) {
			e = errf(http.StatusBadGateway, "extraction failed: %s", shortErr(err))
		}
		slog.Warn("extract failed", "url", target.String(), "status", e.status, "err", e.msg,
			"ms", time.Since(start).Milliseconds())
		writeError(w, e)
		return
	}
	x.cache.put(key, doc)
	slog.Info("extract", "url", target.String(), "source", source, "bytes", len(doc),
		"ms", time.Since(start).Milliseconds())
	writeDoc(w, doc, source)
}

func writeDoc(w http.ResponseWriter, doc []byte, source string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("X-Extractor-Source", source)
	w.Header().Set("Cache-Control", "private, max-age=3600")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(doc)
}

// extract tries Firecrawl first (if configured), then a direct fetch.
func (x *extractor) extract(ctx context.Context, target *url.URL) ([]byte, string, error) {
	if apiErr := x.checkResolvable(ctx, target); apiErr != nil {
		return nil, "", apiErr
	}

	if x.cfg.firecrawlKey != "" {
		page, err := x.fetchFirecrawl(ctx, target)
		if err == nil {
			doc, exErr := x.render(ctx, page)
			if exErr == nil {
				return doc, "firecrawl", nil
			}
			// Rendered page had no article; a direct fetch will not do better
			// for JS-heavy pages, but it costs nothing to try for static ones.
			slog.Info("firecrawl page not extractable, trying direct", "url", target, "err", exErr)
		} else {
			var e *apiError
			if errors.As(err, &e) && e.status == http.StatusUnprocessableEntity {
				return nil, "", e
			}
			slog.Info("firecrawl unavailable, falling back", "url", target, "err", err)
		}
		if ctx.Err() != nil {
			return nil, "", errf(http.StatusGatewayTimeout, "request cancelled")
		}
	}

	page, err := x.fetchDirect(ctx, target)
	if err != nil {
		return nil, "", err
	}
	doc, err := x.render(ctx, page)
	if err != nil {
		return nil, "", err
	}
	return doc, "direct", nil
}

var docTemplate = template.Must(template.New("doc").Parse(`<!DOCTYPE html>
<html{{if .Lang}} lang="{{.Lang}}"{{end}}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{{.Title}}</title>
<link rel="canonical" href="{{.URL}}">
<meta name="generator" content="article-extractor">
</head>
<body>
<article>
<header>
<h1>{{.Title}}</h1>
{{- if or .Byline .Site}}
<p class="byline">{{.Byline}}{{if and .Byline .Site}} · {{end}}{{.Site}}</p>
{{- end}}
<p class="source"><a href="{{.URL}}">{{.URL}}</a></p>
</header>
{{.Content}}
</article>
</body>
</html>
`))

type docData struct {
	Title, Byline, Site, Lang string
	URL                       string
	Content                   template.HTML
}

// render runs readability over a fetched page and wraps the result in a
// minimal HTML5 document.
func (x *extractor) render(ctx context.Context, page *fetchedPage) ([]byte, error) {
	reader, err := charset.NewReader(bytes.NewReader(page.body), page.contentType)
	if err != nil {
		return nil, errf(http.StatusUnprocessableEntity, "unsupported page encoding")
	}
	article, err := readability.FromReader(reader, page.finalURL)
	if err != nil || article.Node == nil {
		return nil, errf(http.StatusUnprocessableEntity, "no article content found")
	}

	var text strings.Builder
	_ = article.RenderText(&text)
	if utf8.RuneCountInString(strings.TrimSpace(text.String())) < x.cfg.minTextChars {
		return nil, errf(http.StatusUnprocessableEntity,
			"extracted content too short (paywall, login wall, or not an article)")
	}

	sanitizeArticle(article.Node, page.finalURL)
	if x.cfg.inlineImages {
		x.inlineImages(ctx, article.Node, page.finalURL)
	}
	var content bytes.Buffer
	if err := html.Render(&content, article.Node); err != nil {
		return nil, fmt.Errorf("render article: %w", err)
	}

	title := strings.TrimSpace(article.Title())
	if title == "" {
		title = page.finalURL.Host
	}
	var out bytes.Buffer
	err = docTemplate.Execute(&out, docData{
		Title:   title,
		Byline:  strings.TrimSpace(article.Byline()),
		Site:    strings.TrimSpace(article.SiteName()),
		Lang:    sanitizeLang(article.Language()),
		URL:     page.finalURL.String(),
		Content: template.HTML(content.String()), // produced by html.Render from a parsed tree
	})
	if err != nil {
		return nil, fmt.Errorf("render document: %w", err)
	}
	return out.Bytes(), nil
}

func sanitizeLang(lang string) string {
	lang = strings.TrimSpace(lang)
	if len(lang) > 35 {
		return ""
	}
	for _, r := range lang {
		if !(r == '-' || r == '_' || (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9')) {
			return ""
		}
	}
	return lang
}

var droppedElements = map[string]bool{
	"script": true, "style": true, "iframe": true, "object": true, "embed": true,
	"form": true, "input": true, "button": true, "noscript": true, "template": true,
}

// sanitizeArticle makes every link and image URL absolute against the final
// page URL and strips the few active bits readability may leave behind.
func sanitizeArticle(n *html.Node, base *url.URL) {
	for c := n.FirstChild; c != nil; {
		next := c.NextSibling
		if c.Type == html.ElementNode && droppedElements[c.Data] {
			n.RemoveChild(c)
		} else {
			sanitizeArticle(c, base)
		}
		c = next
	}
	if n.Type != html.ElementNode {
		return
	}
	attrs := n.Attr[:0]
	for _, a := range n.Attr {
		key := strings.ToLower(a.Key)
		if strings.HasPrefix(key, "on") || key == "style" {
			continue
		}
		switch key {
		case "href", "src", "poster":
			abs := absoluteURL(a.Val, base)
			if abs == "" {
				continue
			}
			a.Val = abs
		case "srcset":
			a.Val = absoluteSrcset(a.Val, base)
		}
		attrs = append(attrs, a)
	}
	n.Attr = attrs
}

func absoluteURL(ref string, base *url.URL) string {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return ""
	}
	if strings.HasPrefix(ref, "#") {
		return ref
	}
	u, err := base.Parse(ref)
	if err != nil {
		return ""
	}
	switch u.Scheme {
	case "http", "https", "mailto":
		return u.String()
	case "data":
		return ref
	}
	return ""
}

func absoluteSrcset(srcset string, base *url.URL) string {
	parts := strings.Split(srcset, ",")
	out := parts[:0]
	for _, p := range parts {
		fields := strings.Fields(p)
		if len(fields) == 0 {
			continue
		}
		if abs := absoluteURL(fields[0], base); abs != "" {
			fields[0] = abs
			out = append(out, strings.Join(fields, " "))
		}
	}
	return strings.Join(out, ", ")
}
