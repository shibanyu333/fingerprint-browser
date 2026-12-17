package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

type manager struct {
	*store
	driver *driver
	root   string
	locks  [64]sync.Mutex
}

func (m *manager) lock(id string) func() {
	// Bound lock storage even if a client submits many unknown IDs.
	slot := crc32.ChecksumIEEE([]byte(strings.ToLower(id))) % uint32(len(m.locks))
	mu := &m.locks[slot]
	mu.Lock()
	return mu.Unlock
}

var localHost = regexp.MustCompile("^(localhost|127[.]0[.]0[.]1)(:[0-9]{1,5})?$")

func failure(w http.ResponseWriter, err error) {
	code := 400
	var e apiError
	if errors.As(err, &e) {
		code = e.status
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(obj{"ok": false, "error": err.Error()})
}

type action func(*http.Request, obj) (obj, error)

func (m *manager) routes() http.Handler {
	mux := http.NewServeMux()
	handle := func(pattern string, fn action) {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			b := obj{}
			if r.Method == "POST" || r.Method == "PUT" {
				raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 20<<20))
				if err != nil {
					failure(w, apiError{413, "请求内容太大"})
					return
				}
				if len(raw) > 0 {
					b, err = decode(raw)
					if err != nil {
						failure(w, err)
						return
					}
				}
			}
			if id := r.PathValue("id"); id != "" && !validID(id) {
				failure(w, errors.New("ID 格式无效"))
				return
			}
			data, err := fn(r, b)
			if err != nil {
				failure(w, err)
				return
			}
			if r.URL.Path == "/api/export" {
				w.Header().Set("Content-Disposition", "attachment; filename=fpb-backup.json")
			}
			if data["code"] == nil && r.URL.Path != "/api/export" {
				data = merge(obj{"ok": true}, data)
			}
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			json.NewEncoder(w).Encode(data)
		})
	}
	handle("GET /api/health", func(*http.Request, obj) (obj, error) {
		return obj{"service": "fingerprint-browser", "backend": "go"}, nil
	})
	m.configRoutes(handle)
	m.browserRoutes(handle)
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		failure(w, apiError{404, "接口不存在或方法错误"})
	})
	mux.Handle("/", http.FileServer(http.Dir(filepath.Join(m.root, "web"))))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
		h.Set("X-Frame-Options", "DENY")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Cache-Control", "no-store")
		origin := "http://" + strings.ToLower(r.Host)
		site := r.Header.Get("Sec-Fetch-Site")
		if !localHost.MatchString(strings.ToLower(r.Host)) || r.URL.IsAbs() || strings.Contains(r.URL.Path, "..") ||
			(r.Header.Get("Origin") != "" && r.Header.Get("Origin") != origin) || (r.Referer() != "" && !strings.HasPrefix(r.Referer(), origin+"/")) ||
			(strings.HasPrefix(r.URL.Path, "/api/") && site != "" && site != "none" && site != "same-origin") {
			failure(w, apiError{403, "管理端只接受本机同源请求"})
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func run() error {
	root, err := os.Getwd()
	if err != nil {
		return err
	}
	if _, err := os.Stat("web/index.html"); err != nil {
		return err
	}
	s, err := openStore(root)
	if err != nil {
		return err
	}
	defer s.lock.Close()
	port, err := strconv.Atoi(first(os.Getenv("PORT"), fmt.Sprint(dict(s.db["settings"])["port"])))
	if err != nil || port < 1 || port > 65535 {
		return errors.New("管理端口无效")
	}
	ln, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return err
	}
	defer ln.Close()
	d, err := startDriver()
	if err != nil {
		return err
	}
	defer d.stop()
	if _, err = d.call("init", nil); err != nil {
		return err
	}
	m := &manager{store: s, driver: d, root: root}
	srv := http.Server{Handler: m.routes(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 30 * time.Second, IdleTimeout: 60 * time.Second}
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ln) }()
	log.Printf("Go 管理端 http://%s", ln.Addr())
	select {
	case <-ctx.Done():
	case <-d.done:
		return errors.New("浏览器适配器意外退出")
	case err := <-done:
		return err
	}
	shutdown, stop := context.WithTimeout(context.Background(), 5*time.Second)
	defer stop()
	return srv.Shutdown(shutdown)
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
