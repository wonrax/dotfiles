package main

import (
	"crypto/sha256"
	"encoding/hex"
	"log/slog"
	"os"
	"path/filepath"
	"time"
)

// diskCache stores rendered documents as files named by the URL's hash.
// The file's mtime is the entry's age. An empty dir disables caching.
type diskCache struct {
	dir string
	ttl time.Duration
}

func newDiskCache(dir string, ttl time.Duration) *diskCache {
	if dir == "" {
		return &diskCache{}
	}
	dir = filepath.Join(dir, "extract")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		slog.Warn("cache disabled", "dir", dir, "err", err)
		return &diskCache{}
	}
	c := &diskCache{dir: dir, ttl: ttl}
	go c.sweepLoop()
	return c
}

func (c *diskCache) path(key string) string {
	sum := sha256.Sum256([]byte(key))
	return filepath.Join(c.dir, hex.EncodeToString(sum[:])+".html")
}

func (c *diskCache) get(key string) ([]byte, bool) {
	if c.dir == "" {
		return nil, false
	}
	p := c.path(key)
	st, err := os.Stat(p)
	if err != nil || time.Since(st.ModTime()) > c.ttl {
		return nil, false
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return nil, false
	}
	return b, true
}

func (c *diskCache) put(key string, doc []byte) {
	if c.dir == "" {
		return
	}
	tmp, err := os.CreateTemp(c.dir, ".tmp-*")
	if err != nil {
		slog.Warn("cache write failed", "err", err)
		return
	}
	_, werr := tmp.Write(doc)
	cerr := tmp.Close()
	if werr != nil || cerr != nil {
		os.Remove(tmp.Name())
		return
	}
	if err := os.Rename(tmp.Name(), c.path(key)); err != nil {
		os.Remove(tmp.Name())
	}
}

func (c *diskCache) sweepLoop() {
	for {
		entries, _ := os.ReadDir(c.dir)
		for _, e := range entries {
			info, err := e.Info()
			if err == nil && time.Since(info.ModTime()) > c.ttl {
				os.Remove(filepath.Join(c.dir, e.Name()))
			}
		}
		time.Sleep(6 * time.Hour)
	}
}
