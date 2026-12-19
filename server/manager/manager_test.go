package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
)

func fixture(t *testing.T, raw string) *manager {
	t.Helper()
	root := t.TempDir()
	if raw != "" {
		if err := os.Mkdir(filepath.Join(root, "data"), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "data/db.json"), []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
	}
	s, err := openStore(root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.lock.Close() })
	return &manager{store: s, root: root}
}

func request(t *testing.T, m *manager, method, path, raw string, want int) obj {
	t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader(raw))
	r.Host = "127.0.0.1:3131"
	w := httptest.NewRecorder()
	m.routes().ServeHTTP(w, r)
	if w.Code != want {
		t.Fatalf("%s returned %d: %s", path, w.Code, w.Body.String())
	}
	data, err := decode(w.Body.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestExistingConfigPreserved(t *testing.T) {
	raw := `{"opaque":9007199254740993,"profiles":[{"id":"original","name":"旧环境","proxy":{"mode":"none"},"fingerprint":{"seed":123,"future":"keep"}}],"settings":{"future":7}}`
	m := fixture(t, raw)
	before := m.snapshot()
	if _, err := openStore(m.root); err == nil {
		t.Fatal("second writer allowed")
	}
	request(t, m, "POST", "/api/profiles", `{"count":2}`, 200)
	after := m.snapshot()
	if !reflect.DeepEqual(find(before["profiles"], "original"), find(after["profiles"], "original")) || after["opaque"] != json.Number("9007199254740993") {
		t.Fatal("legacy data changed")
	}
	saved, err := os.ReadFile(m.path + ".before-go")
	if err != nil || !bytes.Equal(saved, []byte(raw)) {
		t.Fatal("backup mismatch")
	}
	if err = os.WriteFile(m.path, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	request(t, m, "POST", "/api/profiles", "{}", 400)
	if len(list(m.snapshot()["profiles"])) != 3 {
		t.Fatal("failed write published")
	}
	if data, _ := os.ReadFile(m.path); string(data) != "{}" {
		t.Fatal("external changes overwritten")
	}
}

func TestProfileDefaultsAndOptIn(t *testing.T) {
	m := fixture(t, "")
	created := list(request(t, m, "POST", "/api/profiles", `{"count":2}`, 200)["created"])
	p := dict(created[0])
	id := str(p["id"])
	if p["deviceMode"] != "native" || p["dockIcon"] != false || p["automation"] != false || dict(created[1])["id"] == id {
		t.Fatal("unexpected defaults")
	}
	path := "/api/profiles/" + id
	if !followsIP(p) || !followsIP(dict(created[1])) {
		t.Fatal("batch native profiles should follow IP by default")
	}
	request(t, m, "PUT", path, `{"dockIcon":true,"fingerprint":{"autoLocale":false}}`, 200)
	if followsIP(find(m.snapshot()["profiles"], id)) {
		t.Fatal("native opt-out lost")
	}
	if !on(find(m.snapshot()["profiles"], id)["dockIcon"]) {
		t.Fatal("manual opt-in lost")
	}
	clone := dict(request(t, m, "POST", path+"/clone", "{}", 200)["profile"])
	if on(clone["dockIcon"]) || clone["id"] == id {
		t.Fatal("cloned app icon or directory")
	}
	request(t, m, "POST", path+"/capture/start", "{}", 403)
	request(t, m, "POST", path+"/launch", `{"background":true}`, 403)
	args := strings.Join(nativeArgs("/test", p, obj{}, obj{}), " ")
	for _, flag := range []string{"--remote-debugging", "--fingerprint", "--user-agent", "--lang=", "--timezone", "--headless", "--disable-blink"} {
		if strings.Contains(args, flag) {
			t.Errorf("unexpected %s", flag)
		}
	}
}

func TestLocalGuard(t *testing.T) {
	m := fixture(t, "")
	h := m.routes()
	for _, host := range []string{"bad.example", "127.0.0.1:3131"} {
		r := httptest.NewRequest("POST", "/api/profiles", nil)
		r.Host = host
		if host == "127.0.0.1:3131" {
			r.Header.Set("Origin", "https://bad.example")
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != http.StatusForbidden {
			t.Fatal("foreign request accepted")
		}
	}
	request(t, m, "HEAD", "/api/v1/browser/start?user_id=abc", "", 405)
	request(t, m, "POST", "/api/import", `{"profiles":[{"id":"../unsafe","name":"test","fingerprint":{}}]}`, 400)
}

func TestConcurrentUpdates(t *testing.T) {
	m := fixture(t, "")
	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := m.update(func(d obj) error { d["groups"] = append(list(d["groups"]), obj{"id": newID("g")}); return nil }); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if len(list(m.snapshot()["groups"])) != 13 {
		t.Fatal("lost updates")
	}
}

func TestProfileIdentityLifecycle(t *testing.T) {
	m := fixture(t, "")
	created := list(request(t, m, "POST", "/api/profiles", `{"count":3}`, 200)["created"])
	a := dict(created[0])
	id := str(a["id"])
	color := a["iconColor"]
	if num(a["profileNumber"], 0) != 1 || num(dict(created[2])["profileNumber"], 0) != 3 {
		t.Fatal("unexpected allocation order")
	}
	path := "/api/profiles/" + id
	request(t, m, "PUT", path, `{"name":"changed"}`, 200)
	// This store-only fixture has no browser process. The real delete route
	// is covered by test/recovery.test.js against the running Go service.
	if err := m.update(func(db obj) error {
		db["deletedProfiles"] = rows{obj{"profile": find(db["profiles"], id), "deletedAt": now()}}
		db["profiles"] = without(db["profiles"], id)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(obj{"profiles": rows{a}})
	request(t, m, "POST", "/api/import", string(payload), 200)
	request(t, m, "POST", "/api/trash/"+id+"/restore", "", 200)
	request(t, m, "POST", path+"/clone", "{}", 200)
	snapshot := m.snapshot()
	restored := find(snapshot["profiles"], id)
	if restored["iconColor"] != color || num(restored["profileNumber"], 0) != 1 || restored["name"] != "changed" {
		t.Fatal("identity was reassigned")
	}
	used := map[string]bool{}
	for _, v := range list(snapshot["profiles"]) {
		p := dict(v)
		for _, key := range []string{"iconColor", "profileNumber"} {
			val := fmt.Sprint(p[key])
			if val == "<nil>" || used[val] {
				t.Fatalf("invalid %s: %s", key, val)
			}
			used[val] = true
		}
	}
	if len(used) != 10 {
		t.Fatal("expected five distinct numbers and colors")
	}
}
