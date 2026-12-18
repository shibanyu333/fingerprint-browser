package main

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Keep extension fields from older releases, including numbers too large for float64.
type obj = map[string]any
type rows = []any

func str(v any) string { s, _ := v.(string); return s }

func dict(v any) obj { x, _ := v.(obj); return x }

func list(v any) rows { x, _ := v.(rows); return x }

func on(v any) bool { return v == true }

func first(v ...string) string {
	for _, s := range v {
		if s != "" {
			return s
		}
	}
	return ""
}

func merge(ms ...obj) obj {
	d := obj{}
	for _, m := range ms {
		for k, v := range m {
			d[k] = v
		}
	}
	return d
}

func find(a any, id string) obj {
	for _, v := range list(a) {
		if dict(v)["id"] == id {
			return dict(v)
		}
	}
	return nil
}

func without(a any, id string) rows {
	out := rows{}
	for _, v := range list(a) {
		if dict(v)["id"] != id {
			out = append(out, v)
		}
	}
	return out
}

func decode(b []byte) (obj, error) {
	d := json.NewDecoder(bytes.NewReader(b))
	d.UseNumber()
	var o obj
	if d.Decode(&o) != nil || o == nil || d.Decode(new(any)) != io.EOF {
		return nil, errors.New("JSON 格式无效")
	}
	return o, nil
}

func newID(prefix string) string {
	var b [6]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return prefix + "_" + hex.EncodeToString(b[:])
}

var validID = regexp.MustCompile("^[a-zA-Z0-9_-]+$").MatchString

func now() int64 { return time.Now().UnixMilli() }

func defaults() obj {
	return obj{
		"groups":          rows{obj{"id": "default", "name": "未分组", "createdAt": 0}},
		"proxies":         rows{},
		"profiles":        rows{},
		"deletedProfiles": rows{},
		"settings":        obj{"port": 3131, "defaultEngine": "", "windowGrid": obj{"cols": 4, "width": 1024, "height": 720, "gapX": 24, "gapY": 24, "originX": 0, "originY": 40}},
	}
}

func validate(d obj) error {
	seen := map[string]bool{}
	for _, k := range []string{"groups", "proxies", "profiles", "deletedProfiles"} {
		if list(d[k]) == nil {
			return fmt.Errorf("%s 必须为数组", k)
		}
		for _, v := range list(d[k]) {
			p := dict(v)
			if k == "deletedProfiles" {
				p = dict(p["profile"])
			}
			id := strings.ToLower(str(p["id"]))
			if !validID(id) {
				return fmt.Errorf("%s ID 无效", k)
			}
			if k == "profiles" || k == "deletedProfiles" {
				if seen[id] || dict(p["fingerprint"]) == nil {
					return fmt.Errorf("环境 ID 重复或配置不完整")
				}
				seen[id] = true
			}
		}
	}
	return nil
}

type store struct {
	mu       sync.Mutex
	path     string
	lock     *os.File
	db       obj // published snapshots are immutable
	hash     [32]byte
	backedUp bool
}

func openStore(root string) (*store, error) {
	for _, name := range []string{"data", "profiles"} {
		dir := filepath.Join(root, name)
		if err := os.MkdirAll(dir, 0700); err != nil {
			return nil, err
		}
		if st, err := os.Lstat(dir); err != nil || !st.IsDir() {
			return nil, fmt.Errorf("存储目录无效 %s", dir)
		}
		if err := os.Chmod(dir, 0700); err != nil {
			return nil, err
		}
	}
	path := filepath.Join(root, "data", "db.json")
	if info, err := os.Lstat(path); err == nil && !info.Mode().IsRegular() {
		return nil, errors.New("db.json 必须为普通文件，未更改原始数据")
	}
	f, err := os.OpenFile(path+".lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		f.Close()
		return nil, errors.New("此目录已有管理端在运行")
	}
	s := &store{path: path, lock: f, db: defaults()}
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		s.hash = sha256.Sum256(nil)
		s.backedUp = true
		err = s.update(func(obj) error { return nil })
	} else if err == nil {
		var d obj
		d, err = decode(raw)
		if err == nil {
			settings := dict(s.db["settings"])
			user := dict(d["settings"])
			d["settings"] = merge(settings, user, obj{"windowGrid": merge(dict(settings["windowGrid"]), dict(user["windowGrid"]))})
			s.db = merge(s.db, d)
			s.hash = sha256.Sum256(raw)
			err = validate(s.db)
			if err == nil {
				assignIdentities(s.db)
			}
		}
	}
	if err != nil {
		f.Close()
		return nil, fmt.Errorf("无法安全读取配置，停止启动: %w", err)
	}
	return s, nil
}

func (s *store) snapshot() obj { s.mu.Lock(); defer s.mu.Unlock(); return s.db }

func writeAtomic(path string, data []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".save-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

func (s *store) update(edit func(obj) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	prev, err := os.ReadFile(s.path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if sha256.Sum256(prev) != s.hash {
		return errors.New("配置已由其他程序修改，请重启管理端，未覆盖文件")
	}
	raw, err := json.Marshal(s.db)
	if err != nil {
		return err
	}
	next, err := decode(raw)
	if err != nil {
		return err
	}
	if err = edit(next); err != nil {
		return err
	}
	if err = validate(next); err != nil {
		return err
	}
	assignIdentities(next)
	raw, err = json.MarshalIndent(next, "", "  ")
	if err != nil {
		return err
	}
	if !s.backedUp {
		backup := s.path + ".before-go"
		if _, err = os.Lstat(backup); errors.Is(err, os.ErrNotExist) {
			if err = writeAtomic(backup, prev); err != nil {
				return err
			}
		} else if err != nil {
			return err
		}
		s.backedUp = true
	}
	// A legacy process may have saved the database while an adapter was busy.
	latest, readErr := os.ReadFile(s.path)
	if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
		return readErr
	}
	if sha256.Sum256(latest) != s.hash {
		return errors.New("配置保存期间发生变更，已取消写入")
	}
	if err = writeAtomic(s.path, raw); err != nil {
		return err
	}
	s.db = next
	s.hash = sha256.Sum256(raw)
	return nil
}
