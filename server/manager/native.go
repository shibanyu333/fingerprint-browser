package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// The common direct path uses the installed browser without device overrides,
// locale lookups, CDP injection, relay processes or per-profile application copies.
func nativeArgs(dir string, p, opts, grid obj) []string {
	win := dict(p["window"])
	w := num(win["width"], 0)
	if w <= 0 {
		w = num(grid["width"], 1024)
	}
	h := num(win["height"], 0)
	if h <= 0 {
		h = num(grid["height"], 720)
	}
	i := max(num(opts["index"], 0), 0)
	cols := max(num(grid["cols"], 4), 1)
	x := num(grid["originX"], 0) + (i%cols)*(w+num(grid["gapX"], 24))
	y := num(grid["originY"], 40) + (i/cols)*(h+num(grid["gapY"], 24))
	args := []string{
		"--user-data-dir=" + dir,
		"--no-first-run",
		"--no-default-browser-check",
		"--no-service-autorun",
		"--disable-session-crashed-bubble",
		"--hide-crash-restore-bubble",
		"--use-mock-keychain",
		fmt.Sprintf("--window-size=%d,%d", w, h),
		fmt.Sprintf("--window-position=%d,%d", x, y),
	}
	if on(opts["headless"]) {
		args = append(args, "--headless=new")
	}
	if on(p["automation"]) {
		args = append(args, "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0")
	}
	return append(args, "--", first(str(p["startUrl"]), "about:blank"))
}

func (m *manager) startNative(p, opts, settings obj, engines rows) (obj, error) {
	id := str(p["id"])
	target := str(p["engineId"])
	var engine obj
	for _, v := range engines {
		e := dict(v)
		if e["kind"] == "system" && on(e["installed"]) && (target == "" || e["id"] == target) {
			engine = e
			break
		}
	}
	if engine == nil {
		return nil, errors.New("本机模式需要可用的 Chrome、Edge 或 Brave")
	}
	path := str(engine["path"])
	dir := filepath.Join(m.root, "profiles", id)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	if st, err := os.Lstat(dir); err != nil || !st.IsDir() {
		return nil, errors.New("环境目录无效")
	}
	var icon obj
	var err error
	if !on(opts["headless"]) {
		identity := obj{
			"id": id, "name": p["name"], "iconColor": p["iconColor"],
			"profileNumber": p["profileNumber"], "dockIcon": p["dockIcon"],
		}
		icon, err = m.driver.call("icon", obj{"profile": identity, "path": path})
		if err != nil {
			return nil, err
		}
		path = str(icon["path"])
	}
	var done chan struct{}
	if session := str(icon["session"]); session != "" {
		// Release on pre-spawn failure or process exit, never while Chrome is live.
		defer func() {
			release := func() { m.driver.call("releaseIcon", obj{"session": session}) }
			if done == nil {
				release()
			} else {
				go func() { <-done; release() }()
			}
		}()
	}
	portFile := filepath.Join(dir, "DevToolsActivePort")
	if on(p["automation"]) {
		if err := os.Remove(portFile); err != nil && !os.IsNotExist(err) {
			return nil, err
		}
	}
	cmd := exec.Command(path, nativeArgs(dir, p, opts, dict(settings["windowGrid"]))...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	pid := cmd.Process.Pid
	done = make(chan struct{})
	go func() { cmd.Wait(); close(done) }()
	port := 0
	if on(p["automation"]) {
		deadline := time.Now().Add(15 * time.Second)
		for time.Now().Before(deadline) {
			select {
			case <-done:
				return nil, errors.New("浏览器启动后退出")
			case <-time.After(50 * time.Millisecond):
			}
			data, err := os.ReadFile(portFile)
			if err != nil {
				continue
			}
			line, ws, _ := strings.Cut(string(data), "\n")
			if n := num(strings.TrimSpace(line), 0); n > 0 && n <= 65535 && strings.HasPrefix(ws, "/devtools/browser/") {
				port = n
				break
			}
		}
		if port == 0 {
			cmd.Process.Signal(syscall.SIGTERM)
			return nil, errors.New("自动化端口启动超时")
		}
	} else {
		select {
		case <-done:
			return nil, errors.New("浏览器启动后退出")
		case <-time.After(250 * time.Millisecond):
		}
	}
	rt := obj{
		"pid":             pid,
		"iconSession":     icon["session"],
		"settingsWarning": str(icon["warning"]),
		"cdpPort":         port,
		"startedAt":       now(),
		"engineName":      engine["name"],
		"engineId":        engine["id"],
		"headless":        opts["headless"],
		"background":      opts["background"],
	}
	if _, err := m.driver.call("register", obj{"id": id, "runtime": rt}); err != nil {
		cmd.Process.Signal(syscall.SIGTERM)
		return nil, err
	}
	go func() { <-done; m.driver.call("exited", obj{"id": id, "pid": pid}) }()
	delete(rt, "iconSession")
	return merge(rt, obj{"engine": engine["name"], "relayPort": 0, "ipInfo": nil, "fingerprint": obj{}}), nil
}
