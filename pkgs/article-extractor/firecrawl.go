package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
)

type firecrawlResponse struct {
	Success bool   `json:"success"`
	Error   string `json:"error"`
	Data    struct {
		RawHTML  string `json:"rawHtml"`
		Metadata struct {
			SourceURL   string `json:"sourceURL"`
			URL         string `json:"url"`
			StatusCode  int    `json:"statusCode"`
			ContentType string `json:"contentType"`
			Error       string `json:"error"`
		} `json:"metadata"`
	} `json:"data"`
}

// fetchFirecrawl asks Firecrawl's scrape API for the rendered raw HTML. Any
// error here is non-fatal: the caller falls back to a direct fetch.
func (x *extractor) fetchFirecrawl(ctx context.Context, u *url.URL) (*fetchedPage, error) {
	ctx, cancel := context.WithTimeout(ctx, x.cfg.firecrawlTimeout)
	defer cancel()

	payload, _ := json.Marshal(map[string]any{
		"url":             u.String(),
		"formats":         []string{"rawHtml"},
		"onlyMainContent": false,
		"blockAds":        true,
		// Firecrawl's own server-side timeout, kept under ours.
		"timeout": int(x.cfg.firecrawlTimeout.Milliseconds()) - 2000,
	})
	endpoint := strings.TrimRight(x.cfg.firecrawlURL, "/") + "/v2/scrape"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+x.cfg.firecrawlKey)
	req.Header.Set("Content-Type", "application/json")

	resp, err := x.firecrawl.Do(req)
	if err != nil {
		return nil, fmt.Errorf("firecrawl request: %w", err)
	}
	defer resp.Body.Close()

	// JSON-escaped HTML can be noticeably larger than the page itself.
	limit := x.cfg.maxBytes*2 + 64<<10
	raw, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, fmt.Errorf("firecrawl read: %w", err)
	}
	if int64(len(raw)) > limit {
		return nil, errf(http.StatusUnprocessableEntity, "page exceeds %d bytes", x.cfg.maxBytes)
	}
	if resp.StatusCode != http.StatusOK {
		var fr firecrawlResponse
		_ = json.Unmarshal(raw, &fr)
		return nil, fmt.Errorf("firecrawl HTTP %d: %s", resp.StatusCode, firstNonEmpty(fr.Error, "no detail"))
	}

	var fr firecrawlResponse
	if err := json.Unmarshal(raw, &fr); err != nil {
		return nil, fmt.Errorf("firecrawl decode: %w", err)
	}
	if !fr.Success {
		return nil, fmt.Errorf("firecrawl failed: %s", firstNonEmpty(fr.Error, "no detail"))
	}
	md := fr.Data.Metadata
	if md.StatusCode >= 400 {
		return nil, fmt.Errorf("firecrawl: target returned HTTP %d", md.StatusCode)
	}
	if md.ContentType != "" && !isHTMLType(md.ContentType) {
		// Definitive: the target itself is not HTML, no point refetching.
		return nil, errf(http.StatusUnprocessableEntity, "not an HTML page (%s)", mediaType(md.ContentType))
	}
	if strings.TrimSpace(fr.Data.RawHTML) == "" {
		return nil, fmt.Errorf("firecrawl returned empty html")
	}
	if int64(len(fr.Data.RawHTML)) > x.cfg.maxBytes {
		return nil, errf(http.StatusUnprocessableEntity, "page exceeds %d bytes", x.cfg.maxBytes)
	}

	final := u
	for _, cand := range []string{md.URL, md.SourceURL} {
		if cand == "" {
			continue
		}
		if p, apiErr := validateTarget(cand); apiErr == nil {
			final = p
			break
		}
	}
	return &fetchedPage{
		finalURL:    final,
		body:        []byte(fr.Data.RawHTML),
		contentType: "text/html; charset=utf-8", // Firecrawl returns decoded text
	}, nil
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}
