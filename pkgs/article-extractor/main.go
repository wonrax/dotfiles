// article-extractor turns an article URL into a small, reader-friendly HTML
// document for KOReader. Pages are fetched through Firecrawl when an API key
// is configured, falling back to a direct fetch, and then run through
// go-readability.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"
)

type config struct {
	listen           string
	maxBytes         int64
	timeout          time.Duration
	maxRedirects     int
	firecrawlKey     string
	firecrawlURL     string
	firecrawlTimeout time.Duration
	cacheDir         string
	cacheTTL         time.Duration
	minTextChars     int
	maxConcurrent    int
	allowPrivate     bool

	inlineImages  bool
	imageMaxDim   int
	imageQuality  int
	imageMaxCount int
	imageBudget   int64
	imageTimeout  time.Duration
}

func envString(name, def string) string {
	if v, ok := os.LookupEnv(name); ok && v != "" {
		return v
	}
	return def
}

func envInt(name string, def int64) int64 {
	v := os.Getenv(name)
	if v == "" {
		return def
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n <= 0 {
		slog.Warn("ignoring invalid integer env var", "name", name, "value", v)
		return def
	}
	return n
}

func loadConfig() config {
	cacheDir := os.Getenv("CACHE_DIR")
	if cacheDir == "" {
		// systemd's StateDirectory= / CacheDirectory= export these.
		cacheDir = envString("CACHE_DIRECTORY", envString("STATE_DIRECTORY", ""))
	}
	return config{
		listen:           envString("LISTEN_ADDR", "127.0.0.1:8787"),
		maxBytes:         envInt("MAX_BYTES", 10<<20),
		timeout:          time.Duration(envInt("TIMEOUT_S", 20)) * time.Second,
		maxRedirects:     int(envInt("MAX_REDIRECTS", 5)),
		firecrawlKey:     os.Getenv("FIRECRAWL_API_KEY"),
		firecrawlURL:     envString("FIRECRAWL_URL", "https://api.firecrawl.dev"),
		firecrawlTimeout: time.Duration(envInt("FIRECRAWL_TIMEOUT_S", 30)) * time.Second,
		cacheDir:         cacheDir,
		cacheTTL:         time.Duration(envInt("CACHE_TTL_H", 24*7)) * time.Hour,
		minTextChars:     int(envInt("MIN_TEXT_CHARS", 300)),
		maxConcurrent:    int(envInt("MAX_CONCURRENT", 4)),
		allowPrivate:     os.Getenv("ALLOW_PRIVATE_TARGETS") == "1",

		inlineImages:  os.Getenv("INLINE_IMAGES") != "0",
		imageMaxDim:   int(envInt("IMAGE_MAX_DIM", 1200)),
		imageQuality:  min(int(envInt("IMAGE_QUALITY", 70)), 100),
		imageMaxCount: int(envInt("IMAGE_MAX_COUNT", 60)),
		imageBudget:   envInt("IMAGE_BUDGET_BYTES", 12<<20),
		imageTimeout:  time.Duration(envInt("IMAGE_TIMEOUT_S", 20)) * time.Second,
	}
}

func main() {
	slog.SetDefault(slog.New(slog.NewTextHandler(os.Stderr, nil)))
	cfg := loadConfig()
	if len(os.Args) > 1 && os.Args[1] == "-h" {
		fmt.Fprintln(os.Stderr, "usage: article-extractor  (configured via env: LISTEN_ADDR, FIRECRAWL_API_KEY, MAX_BYTES, TIMEOUT_S, CACHE_DIR, ...)")
		os.Exit(2)
	}

	ex := newExtractor(cfg)
	srv := &http.Server{
		Addr:              cfg.listen,
		Handler:           ex.routes(),
		ReadHeaderTimeout: 10 * time.Second,
		WriteTimeout:      cfg.timeout + cfg.firecrawlTimeout + cfg.imageTimeout + 30*time.Second,
		IdleTimeout:       120 * time.Second,
	}

	ln, err := net.Listen("tcp", cfg.listen)
	if err != nil {
		slog.Error("listen failed", "addr", cfg.listen, "err", err)
		os.Exit(1)
	}
	slog.Info("listening", "addr", ln.Addr().String(),
		"firecrawl", cfg.firecrawlKey != "", "cache", cfg.cacheDir != "")

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
	}()
	if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		slog.Error("server failed", "err", err)
		os.Exit(1)
	}
}
