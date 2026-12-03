package main

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"syscall"
	"time"

	"github.com/andybalholm/brotli"
)

const browserUA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
	"(KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36"

// apiError carries the HTTP status the client should see.
type apiError struct {
	status int
	msg    string
}

func (e *apiError) Error() string { return e.msg }

func errf(status int, format string, args ...any) *apiError {
	return &apiError{status: status, msg: fmt.Sprintf(format, args...)}
}

var errBlockedTarget = errors.New("target address is not allowed")

// Ranges that are never fetched on behalf of a client: everything that is
// not plain public unicast, plus CGNAT (which covers Tailscale's 100.64/10).
var blockedPrefixes = func() []netip.Prefix {
	var out []netip.Prefix
	for _, s := range []string{
		"0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "192.0.2.0/24",
		"198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4",
		"64:ff9b::/96", "64:ff9b:1::/48", "100::/64", "2001:db8::/32", "2002::/16",
	} {
		out = append(out, netip.MustParsePrefix(s))
	}
	return out
}()

func isBlockedAddr(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsValid() || !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.IsLoopback() ||
		ip.IsLinkLocalUnicast() || ip.IsMulticast() || ip.IsUnspecified() {
		return true
	}
	for _, p := range blockedPrefixes {
		if p.Contains(ip) {
			return true
		}
	}
	return false
}

// validateTarget checks the URL shape only; address checks happen at dial
// time (direct fetch) or in checkResolvable (before handing to Firecrawl).
func validateTarget(raw string) (*url.URL, *apiError) {
	if raw == "" {
		return nil, errf(http.StatusBadRequest, "missing url parameter")
	}
	if len(raw) > 4096 {
		return nil, errf(http.StatusBadRequest, "url too long")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, errf(http.StatusBadRequest, "invalid url")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, errf(http.StatusBadRequest, "only http and https urls are supported")
	}
	if u.Host == "" || u.Hostname() == "" {
		return nil, errf(http.StatusBadRequest, "url has no host")
	}
	if u.User != nil {
		return nil, errf(http.StatusBadRequest, "urls with credentials are not supported")
	}
	u.Fragment = ""
	u.RawFragment = ""
	return u, nil
}

// checkResolvable rejects hosts that resolve to non-public addresses.
func (x *extractor) checkResolvable(ctx context.Context, u *url.URL) *apiError {
	if x.cfg.allowPrivate {
		return nil
	}
	host := u.Hostname()
	if strings.EqualFold(host, "localhost") || strings.HasSuffix(strings.ToLower(host), ".localhost") {
		return errf(http.StatusForbidden, "target address is not allowed")
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if isBlockedAddr(ip) {
			return errf(http.StatusForbidden, "target address is not allowed")
		}
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	addrs, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return errf(http.StatusBadGateway, "could not resolve host %s", host)
	}
	for _, a := range addrs {
		if isBlockedAddr(a) {
			return errf(http.StatusForbidden, "target address is not allowed")
		}
	}
	return nil
}

func (x *extractor) newDirectClient() *http.Client {
	dialer := &net.Dialer{
		Timeout: 10 * time.Second,
		// Checked on the resolved address of every connection, including
		// each redirect hop, so DNS rebinding cannot reach internal hosts.
		Control: func(_, address string, _ syscall.RawConn) error {
			if x.cfg.allowPrivate {
				return nil
			}
			host, _, err := net.SplitHostPort(address)
			if err != nil {
				return errBlockedTarget
			}
			ip, err := netip.ParseAddr(host)
			if err != nil || isBlockedAddr(ip) {
				return errBlockedTarget
			}
			return nil
		},
	}
	transport := &http.Transport{
		Proxy:                 nil,
		DialContext:           dialer.DialContext,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: x.cfg.timeout,
		DisableCompression:    true, // we ask for br too and decode ourselves
		MaxIdleConns:          16,
		IdleConnTimeout:       60 * time.Second,
		ForceAttemptHTTP2:     true,
	}
	return &http.Client{
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > x.cfg.maxRedirects {
				return errf(http.StatusBadGateway, "too many redirects")
			}
			if _, apiErr := validateTarget(req.URL.String()); apiErr != nil {
				return errf(http.StatusBadGateway, "unsafe redirect: %s", apiErr.msg)
			}
			return nil
		},
	}
}

type fetchedPage struct {
	finalURL    *url.URL
	body        []byte
	contentType string
}

// fetchDirect downloads the page itself with a browser-like request.
func (x *extractor) fetchDirect(ctx context.Context, u *url.URL) (*fetchedPage, error) {
	ctx, cancel := context.WithTimeout(ctx, x.cfg.timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, errf(http.StatusBadRequest, "invalid url")
	}
	req.Header.Set("User-Agent", browserUA)
	req.Header.Set("Accept", "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5")
	req.Header.Set("Accept-Language", "en-US,en;q=0.9")
	req.Header.Set("Accept-Encoding", "gzip, deflate, br")

	resp, err := x.direct.Do(req)
	if err != nil {
		return nil, classifyTransportError(err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return nil, errf(http.StatusBadGateway, "upstream returned HTTP %d", resp.StatusCode)
	}
	ctype := resp.Header.Get("Content-Type")
	if ctype != "" && !isHTMLType(ctype) {
		return nil, errf(http.StatusUnprocessableEntity, "not an HTML page (%s)", mediaType(ctype))
	}
	if resp.ContentLength > x.cfg.maxBytes &&
		resp.Header.Get("Content-Encoding") == "" {
		return nil, errf(http.StatusUnprocessableEntity, "page exceeds %d bytes", x.cfg.maxBytes)
	}

	body, err := decodeBody(resp.Body, resp.Header.Get("Content-Encoding"), x.cfg.maxBytes)
	if err != nil {
		var apiErr *apiError
		if errors.As(err, &apiErr) {
			return nil, apiErr
		}
		return nil, classifyTransportError(err)
	}
	if ctype == "" {
		ctype = http.DetectContentType(body)
		if !isHTMLType(ctype) {
			return nil, errf(http.StatusUnprocessableEntity, "not an HTML page (%s)", mediaType(ctype))
		}
	}
	return &fetchedPage{finalURL: resp.Request.URL, body: body, contentType: ctype}, nil
}

func classifyTransportError(err error) *apiError {
	var apiErr *apiError
	if errors.As(err, &apiErr) {
		return apiErr
	}
	if errors.Is(err, errBlockedTarget) {
		return errf(http.StatusForbidden, "target address is not allowed")
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return errf(http.StatusGatewayTimeout, "upstream timed out")
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return errf(http.StatusGatewayTimeout, "upstream timed out")
	}
	return errf(http.StatusBadGateway, "upstream fetch failed: %s", shortErr(err))
}

func shortErr(err error) string {
	s := err.Error()
	if len(s) > 200 {
		s = s[:200]
	}
	return s
}

// decodeBody undoes Content-Encoding and caps the decoded size.
func decodeBody(r io.Reader, encoding string, maxBytes int64) ([]byte, error) {
	// Bound the compressed stream too, so a slow trickle cannot grow forever.
	r = io.LimitReader(r, maxBytes+1)
	var dec io.Reader
	switch strings.ToLower(strings.TrimSpace(encoding)) {
	case "", "identity":
		dec = r
	case "gzip", "x-gzip":
		gz, err := gzip.NewReader(r)
		if err != nil {
			return nil, errf(http.StatusBadGateway, "invalid gzip response")
		}
		defer gz.Close()
		dec = gz
	case "br":
		dec = brotli.NewReader(r)
	case "deflate":
		// "deflate" is zlib-wrapped per spec, but some servers send raw flate.
		buf, err := io.ReadAll(r)
		if err != nil {
			return nil, err
		}
		if zr, zerr := zlib.NewReader(bytes.NewReader(buf)); zerr == nil {
			defer zr.Close()
			dec = zr
		} else {
			fr := flate.NewReader(bytes.NewReader(buf))
			defer fr.Close()
			dec = fr
		}
	default:
		return nil, errf(http.StatusBadGateway, "unsupported content encoding %q", encoding)
	}
	body, err := io.ReadAll(io.LimitReader(dec, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(body)) > maxBytes {
		return nil, errf(http.StatusUnprocessableEntity, "page exceeds %d bytes", maxBytes)
	}
	return body, nil
}

func mediaType(ctype string) string {
	mt, _, err := mime.ParseMediaType(ctype)
	if err != nil {
		return strings.TrimSpace(strings.SplitN(ctype, ";", 2)[0])
	}
	return mt
}

func isHTMLType(ctype string) bool {
	switch mediaType(ctype) {
	case "text/html", "application/xhtml+xml":
		return true
	}
	return false
}
