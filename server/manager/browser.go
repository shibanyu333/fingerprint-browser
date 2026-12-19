package main

import (
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
)

func query(r *http.Request) obj {
	q := obj{}
	for k, v := range r.URL.Query() {
		q[k] = v[0]
	}
	return q
}

func proxyFor(d, p obj) (obj, error) {
	px := dict(p["proxy"])
	if p["proxy"] != nil && px == nil {
		return nil, errors.New("代理配置无效")
	}
	switch px["mode"] {
	case "pool":
		px = find(d["proxies"], str(px["poolId"]))
	case "custom":
		px = merge(obj{"type": "socks5"}, px)
	case nil, "", "none", "direct", "physical":
		return nil, nil
	default:
		return nil, errors.New("未知网络模式")
	}
	port := num(px["port"], 0)
	switch strings.ToLower(str(px["type"])) {
	case "socks", "socks4", "socks5", "http", "https":
		if strings.TrimSpace(str(px["host"])) != "" && port > 0 && port <= 65535 {
			return px, nil
		}
	}
	return nil, errors.New("代理配置缺失或无效，请重新绑定代理")
}

func (m *manager) browserRoutes(handle router) {
	for path, op := range map[string]string{
		"GET /api/options":               "options",
		"GET /api/engines":               "engines",
		"GET /api/engines/install-state": "engines",
		"POST /api/engines/{id}/install": "install",
		"GET /api/profiles/{id}/size":    "size",
	} {
		handle(path, func(r *http.Request, _ obj) (obj, error) { return m.driver.call(op, obj{"id": r.PathValue("id")}) })
	}
	handle("GET /api/state", m.state)
	handle("GET /api/v1/user/list", m.state)
	handle("GET /api/v1/browser/{op}", m.compat)
	handle("POST /api/profiles/{id}/launch", func(r *http.Request, b obj) (obj, error) {
		info, err := m.launch(r.PathValue("id"), b, false)
		return obj{"info": info}, err
	})
	handle("POST /api/profiles/{id}/close", func(r *http.Request, _ obj) (obj, error) { return m.close(r.PathValue("id")) })
	for _, s := range []string{"launch", "close", "close-all"} {
		handle("POST /api/batch/"+s, m.batch)
	}
	for _, s := range []string{"ip", "proxies", "profiles/{id}"} {
		handle("POST /api/"+s+"/check", m.check)
	}
	for route, op := range map[string]string{
		"GET /api/profiles/{id}/connection":                 "connection",
		"GET /api/profiles/{id}/cookies":                    "cookies",
		"GET /api/profiles/{id}/capture":                    "status",
		"POST /api/profiles/{id}/capture/start":             "start",
		"POST /api/profiles/{id}/capture/stop":              "stop",
		"GET /api/profiles/{id}/capture/requests":           "requests",
		"GET /api/profiles/{id}/capture/requests/{request}": "request",
		"POST /api/profiles/{id}/capture/wait":              "wait",
		"GET /api/profiles/{id}/capture/har":                "har",
	} {
		handle(route, func(r *http.Request, b obj) (obj, error) {
			id := r.PathValue("id")
			if op == "start" || op == "stop" {
				defer m.lock(id)()
			}
			p := find(m.snapshot()["profiles"], id)
			if p == nil {
				return nil, apiError{404, "环境不存在"}
			}
			if op == "connection" || op == "cookies" || op == "start" {
				if !on(p["automation"]) {
					return nil, apiError{403, "请先为该环境开启自动化端口"}
				}
				rt, err := m.driver.call("runtime", nil)
				if err != nil {
					return nil, err
				}
				live := dict(dict(rt["live"])[id])
				if live == nil {
					return nil, apiError{409, "环境尚未运行，请先打开环境"}
				}
				if num(live["cdpPort"], 0) == 0 {
					return nil, apiError{409, "当前会话没有调试端口，请关闭并重新打开此环境"}
				}
				if op != "start" {
					return m.driver.call(op, obj{"id": id, "profile": obj{"name": p["name"]}, "query": query(r)})
				}
			}
			return m.driver.call("capture", obj{"action": op, "id": id, "body": b, "query": query(r), "request": r.PathValue("request")})
		})
	}
}

func (m *manager) state(r *http.Request, _ obj) (obj, error) {
	d := m.snapshot()
	simple := r.URL.Path == "/api/v1/user/list"
	fps := rows{}
	if !simple {
		for _, v := range list(d["profiles"]) {
			if dict(v)["deviceMode"] == "native" {
				fps = append(fps, nil)
			} else {
				fps = append(fps, dict(v)["fingerprint"])
			}
		}
	}
	rt, err := m.driver.call("runtime", obj{"fps": fps, "liveOnly": simple})
	if err != nil {
		return nil, err
	}
	live := dict(rt["live"])
	out := rows{}
	for i, v := range list(d["profiles"]) {
		p := dict(v)
		id := str(p["id"])
		current := dict(live[id])
		if simple {
			out = append(out, obj{
				"user_id":         id,
				"profileNumber":   p["profileNumber"],
				"iconColor":       p["iconColor"],
				"name":            p["name"],
				"group_id":        p["group"],
				"remark":          p["notes"],
				"running":         current != nil,
				"automation":      on(p["automation"]),
				"headless":        on(p["headless"]),
				"runningHeadless": on(current["headless"]),
				"settingsWarning": str(current["settingsWarning"]),
				"deviceMode":      first(str(p["deviceMode"]), "custom"),
				"dockIcon":        on(p["dockIcon"]),
			})
			continue
		}
		px, err := proxyFor(d, p)
		label := "直连模式（本机当前 IP）"
		if err != nil {
			label = err.Error()
		} else if px != nil {
			label = fmt.Sprintf("%s://%s:%v", str(px["type"]), str(px["host"]), px["port"])
		} else if dict(p["proxy"])["mode"] == "physical" {
			label = "物理网卡直连"
		}
		ua := list(rt["ua"])[i]
		out = append(out, merge(p, obj{"running": current != nil, "runtime": current, "ua": ua, "proxyLabel": label, "proxyResolved": px != nil}))
	}
	if simple {
		return obj{"code": 0, "data": obj{"list": out}}, nil
	}
	return obj{
		"profiles":     out,
		"groups":       d["groups"],
		"proxies":      d["proxies"],
		"settings":     d["settings"],
		"engines":      rt["engines"],
		"runningCount": len(live),
	}, nil
}

func (m *manager) check(r *http.Request, b obj) (obj, error) {
	id := r.PathValue("id")
	var p, px obj
	var err error
	physical := b["mode"] == "physical"
	if id != "" {
		defer m.lock(id)()
		d := m.snapshot()
		p = find(d["profiles"], id)
		if p == nil {
			return nil, apiError{404, "环境不存在"}
		}
		px, err = proxyFor(d, p)
		if err != nil {
			return nil, err
		}
		physical = dict(p["proxy"])["mode"] == "physical"
	} else if r.URL.Path == "/api/proxies/check" {
		px = b
	}
	out, err := m.driver.call("check", obj{"id": id, "profile": p, "proxy": px, "physical": physical})
	if err == nil && p != nil {
		err = m.update(func(d obj) error {
			p := find(d["profiles"], id)
			p["lastIpInfo"] = out["info"]
			if followsIP(p) {
				p["fingerprint"] = out["fingerprint"]
			}
			return nil
		})
	}
	return out, err
}

func followsIP(p obj) bool {
	auto := dict(p["fingerprint"])["autoLocale"]
	if p["deviceMode"] == "native" {
		return auto == true
	}
	return auto != false
}

func (m *manager) launch(id string, b obj, compat bool) (obj, error) {
	defer m.lock(id)()
	d := m.snapshot()
	p := find(d["profiles"], id)
	if p == nil {
		return nil, apiError{404, "环境不存在"}
	}
	if on(b["background"]) && !on(p["automation"]) {
		return nil, apiError{403, "请先为该环境开启 AI 自动化"}
	}
	rt, err := m.driver.call("runtime", nil)
	if err != nil {
		return nil, err
	}
	if live := dict(dict(rt["live"])[id]); live != nil {
		if compat || on(b["background"]) {
			return live, nil
		}
		return nil, apiError{409, "环境已经在运行中"}
	}
	px, err := proxyFor(d, p)
	if err != nil {
		return nil, err
	}
	physical := dict(p["proxy"])["mode"] == "physical"
	headless, ok := b["headless"].(bool)
	if !ok {
		headless = on(p["headless"])
	}
	headless = headless || on(b["background"])
	opts := obj{
		"background":    on(b["background"]),
		"headless":      headless,
		"index":         num(b["index"], 0),
		"physicalRoute": physical,
		"force":         on(b["force"]),
	}
	var info obj
	if p["deviceMode"] == "native" && !followsIP(p) && !physical && px == nil {
		info, err = m.startNative(p, opts, dict(d["settings"]), list(rt["engines"]))
	} else {
		info, err = m.driver.call("launch", obj{"profile": p, "opts": opts, "proxy": px, "settings": d["settings"]})
	}
	if err != nil {
		return nil, err
	}
	err = m.update(func(db obj) error {
		saved := find(db["profiles"], id)
		saved["lastRunAt"] = now()
		if info["ipInfo"] != nil {
			saved["lastIpInfo"] = info["ipInfo"]
		}
		if saved["deviceMode"] != "native" {
			saved["appliedFingerprint"] = info["fingerprint"]
		}
		if info["ipInfo"] != nil && followsIP(saved) {
			saved["fingerprint"] = merge(dict(saved["fingerprint"]), dict(info["fingerprint"]))
		}
		return nil
	})
	if err != nil {
		info["settingsWarning"] = "已启动，未保存运行时间：" + err.Error()
	}
	return info, nil
}

func (m *manager) close(id string) (obj, error) {
	defer m.lock(id)()
	return m.driver.call("close", obj{"id": id})
}

func (m *manager) batch(r *http.Request, b obj) (obj, error) {
	ids := list(b["ids"])
	all := strings.HasSuffix(r.URL.Path, "close-all")
	if all {
		rt, err := m.driver.call("runtime", nil)
		if err != nil {
			return nil, err
		}
		ids = rows{}
		for k := range dict(rt["live"]) {
			ids = append(ids, k)
		}
	} else if ids == nil {
		return nil, errors.New("环境 ID 必须为数组")
	}
	opening := strings.HasSuffix(r.URL.Path, "/launch")
	results := rows{}
	closed := 0
	slot := 0
	for _, v := range ids {
		id := str(v)
		if !validID(id) {
			continue
		}
		if !opening {
			out, err := m.close(id)
			if err != nil {
				return nil, err
			}
			if on(out["ok"]) {
				closed++
			}
			continue
		}
		p := find(m.snapshot()["profiles"], id)
		if p == nil {
			continue
		}
		info, err := m.launch(id, obj{"index": slot, "force": b["force"], "headless": b["headless"]}, false)
		item := obj{"id": id, "name": p["name"], "ok": err == nil}
		if err != nil {
			item["error"] = err.Error()
		} else {
			item["info"] = info
			if !on(info["headless"]) {
				slot++
			}
			time.Sleep(300 * time.Millisecond)
		}
		results = append(results, item)
	}
	return obj{"results": results, "closed": closed}, nil
}

func (m *manager) compat(r *http.Request, _ obj) (obj, error) {
	op := r.PathValue("op")
	q := query(r)
	id := first(str(q["profile_id"]), str(q["user_id"]))
	if r.Method != "GET" && op != "active" {
		return nil, apiError{405, "需要 GET"}
	}
	profiles := m.snapshot()["profiles"]
	p := find(profiles, id)
	if p == nil {
		for _, v := range list(profiles) {
			if dict(v)["name"] == id {
				if p != nil {
					return obj{"code": -1, "msg": "环境重名，请使用 ID"}, nil
				}
				p = dict(v)
			}
		}
	}
	id = str(p["id"])
	var info obj
	var err error
	switch op {
	case "start":
		opts := obj{"force": q["force"] == "1"}
		switch q["headless"] {
		case "1", "true":
			opts["headless"] = true
		case "0", "false":
			opts["headless"] = false
		}
		info, err = m.launch(id, opts, true)
	case "stop":
		if p != nil {
			_, err = m.close(id)
		}
	case "active":
		var rt obj
		rt, err = m.driver.call("runtime", nil)
		info = dict(dict(rt["live"])[id])
	default:
		return nil, apiError{404, "未知操作"}
	}
	if err != nil {
		return obj{"code": -1, "msg": err.Error()}, nil
	}
	data := obj{"status": "Inactive"}
	if info != nil {
		port, addr := "", ""
		if on(p["automation"]) && num(info["cdpPort"], 0) > 0 {
			port = fmt.Sprint(info["cdpPort"])
			addr = "127.0.0.1:" + port
		}
		endpoint := ""
		if addr != "" {
			endpoint = "http://" + addr
		}
		data = obj{
			"status":     "Active",
			"debug_port": port,
			"ws":         obj{"puppeteer": endpoint, "selenium": addr},
			"headless":   info["headless"],
			"ip":         str(dict(info["ipInfo"])["ip"]),
		}
	}
	return obj{"code": 0, "msg": "success", "data": data}, nil
}
