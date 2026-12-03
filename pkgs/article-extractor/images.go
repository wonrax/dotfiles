package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"image"
	"image/draw"
	"image/jpeg"
	"image/png"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"

	_ "image/gif"

	xdraw "golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
	"golang.org/x/net/html"
)

// CREngine (KOReader's HTML renderer) never fetches remote images, but it
// does render data: URIs. So every article image is downloaded here, scaled
// down for an e-reader screen, re-encoded and embedded.

const maxImageDownload = 8 << 20

type imageRef struct {
	node *html.Node
	src  string
}

// inlineImages replaces img sources under root with data: URIs. Images that
// cannot be fetched or decoded are removed, leaving their alt text, so the
// reader shows no empty placeholder boxes.
func (x *extractor) inlineImages(ctx context.Context, root *html.Node, page *url.URL) {
	var refs []imageRef
	var drop, strip []*html.Node
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if n.Type == html.ElementNode {
			switch n.Data {
			case "source":
				// <picture> alternatives; the <img> fallback is what we keep.
				drop = append(drop, n)
			case "img":
				if src := pickImageSource(n, x.cfg.imageMaxDim); src != "" {
					refs = append(refs, imageRef{node: n, src: src})
				} else {
					strip = append(strip, n)
				}
			}
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(root)
	// Mutate only after the walk so sibling iteration is not cut short.
	for _, n := range drop {
		if n.Parent != nil {
			n.Parent.RemoveChild(n)
		}
	}
	for _, n := range strip {
		replaceWithAlt(n)
	}
	if len(refs) == 0 {
		return
	}
	if len(refs) > x.cfg.imageMaxCount {
		for _, r := range refs[x.cfg.imageMaxCount:] {
			replaceWithAlt(r.node)
		}
		refs = refs[:x.cfg.imageMaxCount]
	}

	ctx, cancel := context.WithTimeout(ctx, x.cfg.imageTimeout)
	defer cancel()

	results := make([]string, len(refs))
	sem := make(chan struct{}, 4)
	var wg sync.WaitGroup
	for i, r := range refs {
		if strings.HasPrefix(r.src, "data:") {
			results[i] = r.src // already embedded; size-checked below
			continue
		}
		wg.Add(1)
		go func(i int, src string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			uri, err := x.fetchImage(ctx, src, page)
			if err != nil {
				slog.Debug("image dropped", "src", src, "err", err)
				return
			}
			results[i] = uri
		}(i, r.src)
	}
	wg.Wait()

	budget := x.cfg.imageBudget
	kept := 0
	for i, r := range refs {
		uri := results[i]
		if uri == "" || int64(len(uri)) > budget {
			replaceWithAlt(r.node)
			continue
		}
		budget -= int64(len(uri))
		kept++
		setImageAttrs(r.node, uri)
	}
	slog.Info("images inlined", "page", page.String(), "found", len(refs), "kept", kept)
}

// pickImageSource picks the smallest srcset candidate at least targetW
// wide (else the largest), falling back to src and common lazy-load attrs.
func pickImageSource(n *html.Node, targetW int) string {
	attr := func(name string) string {
		for _, a := range n.Attr {
			if a.Key == name {
				return strings.TrimSpace(a.Val)
			}
		}
		return ""
	}
	var above, largest string
	aboveW, largestW := 0, 0
	lastDensity := ""
	for _, srcset := range []string{attr("srcset"), attr("data-srcset")} {
		for _, cand := range strings.Split(srcset, ",") {
			f := strings.Fields(cand)
			if len(f) == 0 {
				continue
			}
			if len(f) < 2 || !strings.HasSuffix(f[1], "w") {
				lastDensity = f[0] // "1x, 2x" lists go low to high
				continue
			}
			w, err := strconv.Atoi(strings.TrimSuffix(f[1], "w"))
			if err != nil {
				continue
			}
			if w >= targetW && (above == "" || w < aboveW) {
				above, aboveW = f[0], w
			}
			if w > largestW {
				largest, largestW = f[0], w
			}
		}
	}
	switch {
	case above != "":
		return above
	case largest != "":
		return largest
	}
	for _, name := range []string{"src", "data-src", "data-original", "data-lazy-src"} {
		// Skip 1x1 lazy-load placeholders embedded as data: GIFs.
		if v := attr(name); v != "" && !strings.HasPrefix(v, "data:image/gif") {
			return v
		}
	}
	return lastDensity
}

func (x *extractor) fetchImage(ctx context.Context, src string, page *url.URL) (string, error) {
	if strings.HasPrefix(src, "data:") {
		return src, nil
	}
	u, apiErr := validateTarget(src)
	if apiErr != nil {
		return "", apiErr
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", browserUA)
	req.Header.Set("Accept", "image/webp,image/png,image/jpeg,image/*;q=0.8")
	req.Header.Set("Accept-Encoding", "gzip, deflate, br")
	req.Header.Set("Referer", page.String())
	resp, err := x.direct.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", errf(http.StatusBadGateway, "image HTTP %d", resp.StatusCode)
	}
	body, err := decodeBody(resp.Body, resp.Header.Get("Content-Encoding"), maxImageDownload)
	if err != nil {
		return "", err
	}
	if mediaType(resp.Header.Get("Content-Type")) == "image/svg+xml" ||
		bytes.Contains(body[:min(len(body), 512)], []byte("<svg")) {
		// CREngine renders SVG itself; keep small ones as-is.
		if len(body) > 256<<10 {
			return "", errf(http.StatusUnprocessableEntity, "svg too large")
		}
		return "data:image/svg+xml;base64," + base64.StdEncoding.EncodeToString(body), nil
	}
	return x.reencode(body)
}

// reencode scales an image to fit imageMaxDim and encodes it as JPEG, or PNG
// when it has transparency (diagrams, logos).
func (x *extractor) reencode(body []byte) (string, error) {
	cfg, _, err := image.DecodeConfig(bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	if cfg.Width < 24 || cfg.Height < 24 {
		return "", errf(http.StatusUnprocessableEntity, "tracking pixel")
	}
	if cfg.Width*cfg.Height > 40_000_000 {
		return "", errf(http.StatusUnprocessableEntity, "image too large")
	}
	src, _, err := image.Decode(bytes.NewReader(body))
	if err != nil {
		return "", err
	}

	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	maxDim := x.cfg.imageMaxDim
	if w > maxDim || h > maxDim {
		if w >= h {
			h = max(1, h*maxDim/w)
			w = maxDim
		} else {
			w = max(1, w*maxDim/h)
			h = maxDim
		}
	}
	dst := image.NewRGBA(image.Rect(0, 0, w, h))
	if w == b.Dx() && h == b.Dy() {
		draw.Draw(dst, dst.Bounds(), src, b.Min, draw.Src)
	} else {
		xdraw.CatmullRom.Scale(dst, dst.Bounds(), src, b, xdraw.Src, nil)
	}

	var out bytes.Buffer
	if hasAlpha(dst) {
		enc := png.Encoder{CompressionLevel: png.BestCompression}
		if err := enc.Encode(&out, dst); err != nil {
			return "", err
		}
		return "data:image/png;base64," + base64.StdEncoding.EncodeToString(out.Bytes()), nil
	}
	if err := jpeg.Encode(&out, dst, &jpeg.Options{Quality: x.cfg.imageQuality}); err != nil {
		return "", err
	}
	return "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(out.Bytes()), nil
}

func hasAlpha(img *image.RGBA) bool {
	for i := 3; i < len(img.Pix); i += 4 {
		if img.Pix[i] != 0xff {
			return true
		}
	}
	return false
}

func setImageAttrs(n *html.Node, uri string) {
	attrs := n.Attr[:0]
	for _, a := range n.Attr {
		switch a.Key {
		case "src", "srcset", "sizes", "data-src", "data-srcset", "data-original",
			"data-lazy-src", "loading", "decoding", "width", "height":
			continue
		}
		attrs = append(attrs, a)
	}
	n.Attr = append(attrs, html.Attribute{Key: "src", Val: uri})
}

// replaceWithAlt swaps an image for its alt text (or nothing).
func replaceWithAlt(n *html.Node) {
	if n.Parent == nil {
		return
	}
	alt := ""
	for _, a := range n.Attr {
		if a.Key == "alt" {
			alt = strings.TrimSpace(a.Val)
		}
	}
	if alt != "" {
		em := &html.Node{Type: html.ElementNode, Data: "em"}
		em.AppendChild(&html.Node{Type: html.TextNode, Data: "[" + alt + "]"})
		n.Parent.InsertBefore(em, n)
	}
	n.Parent.RemoveChild(n)
}
