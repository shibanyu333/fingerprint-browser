package main

import (
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
)

type router func(string, action)

func num(v any, def int) int {
	n, e := strconv.Atoi(fmt.Sprint(v))
	if e != nil {
		return def
	}
	return n
}

func (m *manager) edit(fn func(obj) (obj, error)) (obj, error) {
	var result obj
	err := m.update(func(db obj) error {
		var err error
		result, err = fn(db)
		return err
	})
	return result, err
}

func (m *manager) configRoutes(handle router) {
	handle("GET /api/export", func(*http.Request, obj) (obj, error) {
		d := m.snapshot()
		return obj{"version": 1, "exportedAt": now(), "groups": d["groups"], "profiles": d["profiles"], "proxies": d["proxies"]}, nil
	})
	handle("POST /api/import", func(_ *http.Request, b obj) (obj, error) {
		return m.edit(func(d obj) (obj, error) { return importBackup(d, b) })
	})
	handle("GET /api/trash", func(*http.Request, obj) (obj, error) {
		out := rows{}
		for _, x := range list(m.snapshot()["deletedProfiles"]) {
			e := dict(x)
			p := dict(e["profile"])
			out = append(out, obj{"id": p["id"], "name": p["name"], "deletedAt": e["deletedAt"]})
		}
		return obj{"profiles": out}, nil
	})
	handle("POST /api/trash/{id}/restore", func(r *http.Request, _ obj) (obj, error) {
		id := r.PathValue("id")
		defer m.lock(id)()
		return m.edit(func(d obj) (obj, error) {
			deleted := list(d["deletedProfiles"])
			for i, x := range deleted {
				p := dict(dict(x)["profile"])
				if p["id"] != id {
					continue
				}
				if find(d["groups"], str(p["group"])) == nil {
					p["group"] = "default"
				}
				d["profiles"] = append(list(d["profiles"]), p)
				d["deletedProfiles"] = append(deleted[:i], deleted[i+1:]...)
				return obj{"id": id}, nil
			}
			return nil, apiError{404, "回收站中没有这个环境"}
		})
	})
	handle("PUT /api/settings", func(_ *http.Request, b obj) (obj, error) {
		return m.edit(func(d obj) (obj, error) {
			if b["port"] != nil && (num(b["port"], 0) < 1 || num(b["port"], 0) > 65535) {
				return nil, errors.New("管理端口无效")
			}
			if b["windowGrid"] != nil {
				b["windowGrid"] = merge(dict(dict(d["settings"])["windowGrid"]), dict(b["windowGrid"]))
			}
			d["settings"] = merge(dict(d["settings"]), b)
			return obj{"settings": d["settings"]}, nil
		})
	})
	handle("POST /api/profiles", func(_ *http.Request, b obj) (obj, error) {
		return m.edit(func(d obj) (obj, error) {
			count := min(100, max(1, num(b["count"], 1)))
			created := rows{}
			for i := 1; i <= count; i++ {
				p := obj{
					"id":         newID("env"),
					"group":      "default",
					"name":       "新环境",
					"tags":       rows{},
					"shop":       "",
					"account":    "",
					"notes":      "",
					"startUrl":   "",
					"engineId":   "",
					"automation": false,
					"headless":   false,
					"dockIcon":   false,
					"proxy":      obj{"mode": "direct"},
					"window":     obj{},
					"createdAt":  now(),
					"lastRunAt":  0,
					"lastIpInfo": b["lastIpInfo"],
					"deviceMode": "native",
				}
				if b["deviceMode"] == nil && (dict(b["fingerprint"])["platform"] != nil || strings.HasPrefix(str(b["engineId"]), "fp-")) {
					p["deviceMode"] = "custom"
				}
				if err := m.applyProfile(p, b, count > 1); err != nil {
					return nil, err
				}
				if count > 1 {
					p["name"] = fmt.Sprintf("%s-%02d", first(str(b["name"]), "环境"), i)
				}
				p["iconColor"] = nextColor(d)
				created = append(created, p)
				d["profiles"] = append(list(d["profiles"]), p)
			}
			return obj{"created": created}, nil
		})
	})
	for _, pattern := range []string{
		"PUT /api/profiles/{id}",
		"POST /api/profiles/{id}/clone",
		"POST /api/profiles/{id}/reseed",
		"DELETE /api/profiles/{id}",
	} {
		handle(pattern, m.modifyProfile)
	}
	handle("POST /api/batch/move-group", func(_ *http.Request, b obj) (obj, error) {
		return m.edit(func(d obj) (obj, error) {
			group := first(str(b["group"]), "default")
			if find(d["groups"], group) == nil {
				return nil, apiError{404, "分组不存在"}
			}
			if list(b["ids"]) == nil {
				return nil, errors.New("环境 ID 必须为数组")
			}
			for _, id := range list(b["ids"]) {
				if p := find(d["profiles"], str(id)); p != nil {
					p["group"] = group
				}
			}
			return nil, nil
		})
	})
	for _, kind := range []string{"groups", "proxies"} {
		for _, method := range []string{"POST", "PUT", "DELETE"} {
			pattern := method + " /api/" + kind
			if method != "POST" {
				pattern += "/{id}"
			}
			handle(pattern, func(r *http.Request, b obj) (obj, error) {
				return m.edit(func(d obj) (obj, error) { return modifyEntry(d, kind, r, b) })
			})
		}
	}
	handle("POST /api/proxies/import", func(_ *http.Request, b obj) (obj, error) {
		parsed, err := m.driver.call("parse", obj{"body": b})
		if err != nil {
			return nil, err
		}
		return m.edit(func(d obj) (obj, error) {
			for _, entry := range list(parsed["added"]) {
				d["proxies"] = append(list(d["proxies"]), merge(dict(entry), obj{"id": newID("px"), "createdAt": now(), "lastCheck": nil}))
			}
			return obj{"added": len(list(parsed["added"])), "errors": parsed["errors"], "proxies": d["proxies"]}, nil
		})
	})
}

func nextColor(d obj) string {
	used := map[string]bool{}
	for _, p := range list(d["profiles"]) {
		used[str(dict(p)["iconColor"])] = true
	}
	for _, e := range list(d["deletedProfiles"]) {
		used[str(dict(dict(e)["profile"])["iconColor"])] = true
	}
	for i := 0; ; i++ {
		// Match the existing list palette. Vary shades within its color families.
		palette := [...]int{0x6854c4, 0xbd4e28, 0x2874aa, 0xba4679, 0x986a15, 0x484f9f, 0xaa393f, 0x377f96, 0x965397}
		c := fmt.Sprintf("#%06x", (palette[i%len(palette)]+(i/len(palette))*0x030507)&0xffffff)
		if !used[c] {
			return c
		}
	}
}

func (m *manager) applyProfile(p, b obj, random bool) error {
	for _, k := range strings.Fields("name group tags shop account notes engineId startUrl automation headless dockIcon proxy window deviceMode") {
		if b[k] != nil {
			p[k] = b[k]
		}
	}
	if mode := p["deviceMode"]; mode != nil && mode != "native" && mode != "custom" {
		return errors.New("设备模式无效")
	}
	if strings.TrimSpace(str(p["name"])) == "" {
		return errors.New("环境名称不能为空")
	}
	if p["deviceMode"] == "native" {
		if strings.HasPrefix(str(p["engineId"]), "fp-") {
			return errors.New("本机模式需要系统浏览器")
		}
		if p["fingerprint"] == nil {
			p["fingerprint"] = obj{"autoLocale": false, "spoofScreen": false}
		}
	} else if b["fingerprint"] != nil || random || p["fingerprint"] == nil {
		fp := merge(dict(p["fingerprint"]), dict(b["fingerprint"]))
		out, err := m.driver.call("legacy", obj{"body": fp, "random": random})
		if err != nil {
			return err
		}
		p["fingerprint"] = merge(fp, dict(out["fingerprint"]))
	}
	p["updatedAt"] = now()
	return nil
}

func (m *manager) modifyProfile(r *http.Request, b obj) (obj, error) {
	id := r.PathValue("id")
	defer m.lock(id)()
	if find(m.snapshot()["profiles"], id) == nil {
		return nil, apiError{404, "环境不存在"}
	}
	purge := r.Method == "DELETE" && r.URL.Query().Get("purge") == "1"
	if r.Method == "DELETE" {
		if _, err := m.driver.call("close", obj{"id": id}); err != nil {
			return nil, err
		}
	}
	out, err := m.edit(func(d obj) (obj, error) {
		p := find(d["profiles"], id)
		switch {
		case r.Method == "DELETE":
			d["profiles"] = without(d["profiles"], id)
			if !purge {
				d["deletedProfiles"] = append(rows{obj{"profile": p, "deletedAt": now()}}, list(d["deletedProfiles"])...)
			}
			return nil, nil
		case strings.HasSuffix(r.URL.Path, "/clone"):
			p = merge(p, obj{
				"id":         newID("env"),
				"name":       str(p["name"]) + "-副本",
				"dockIcon":   false,
				"iconColor":  nextColor(d),
				"createdAt":  now(),
				"lastRunAt":  0,
				"lastIpInfo": nil,
			})
			delete(p, "appliedFingerprint")
			if err := m.applyProfile(p, nil, true); err != nil {
				return nil, err
			}
			d["profiles"] = append(list(d["profiles"]), p)
		case strings.HasSuffix(r.URL.Path, "/reseed"):
			if p["deviceMode"] == "native" {
				return nil, errors.New("本机模式无需随机指纹")
			}
			if b["platform"] != nil {
				dict(p["fingerprint"])["platform"] = b["platform"]
			}
			if err := m.applyProfile(p, nil, true); err != nil {
				return nil, err
			}
		default:
			if err := m.applyProfile(p, b, false); err != nil {
				return nil, err
			}
		}
		return obj{"profile": p}, nil
	})
	if err == nil && purge {
		return m.driver.call("purge", obj{"id": id})
	}
	return out, err
}

func modifyEntry(d obj, k string, r *http.Request, b obj) (obj, error) {
	id := r.PathValue("id")
	e := find(d[k], id)
	key, prefix := "group", "g"
	if k == "proxies" {
		key, prefix = "proxy", "px"
	}
	if r.Method == "POST" {
		id = newID(prefix)
		e = obj{"id": id, "createdAt": now()}
		d[k] = append(list(d[k]), e)
	}
	if e == nil {
		return nil, apiError{404, "记录不存在"}
	}
	if r.Method == "DELETE" {
		if k == "groups" && id == "default" {
			return nil, errors.New("默认分组不能删除")
		}
		for _, v := range list(d["profiles"]) {
			p := dict(v)
			px := dict(p["proxy"])
			if k == "groups" && p["group"] == id {
				p["group"] = "default"
			}
			if k == "proxies" && px["mode"] == "pool" && px["poolId"] == id && r.URL.Query().Get("force") != "1" {
				return nil, apiError{409, "有环境正在使用这条代理"}
			}
		}
		d[k] = without(d[k], id)
		return nil, nil
	}
	if k == "groups" {
		e["name"] = strings.TrimSpace(str(b["name"]))
		if e["name"] == "" {
			return nil, errors.New("分组名不能为空")
		}
	} else {
		for _, field := range strings.Fields("type host port label username password note lastCheck") {
			if b[field] != nil {
				e[field] = b[field]
			}
		}
		host := strings.TrimSpace(str(e["host"]))
		port := num(e["port"], 0)
		if host == "" || port < 1 || port > 65535 {
			return nil, errors.New("代理地址或端口无效")
		}
		e["host"] = host
		e["port"] = port
		e["type"] = first(str(e["type"]), "socks5")
		e["label"] = first(str(e["label"]), fmt.Sprintf("%s:%d", host, port))
	}
	return obj{key: e}, nil
}

func importBackup(d, b obj) (obj, error) {
	if list(b["profiles"]) == nil {
		return nil, errors.New("备份文件格式不对")
	}
	used := map[string]bool{}
	for _, p := range list(d["profiles"]) {
		used[strings.ToLower(str(dict(p)["id"]))] = true
	}
	for _, e := range list(d["deletedProfiles"]) {
		used[strings.ToLower(str(dict(dict(e)["profile"])["id"]))] = true
	}
	for _, k := range []string{"groups", "proxies", "profiles"} {
		if b[k] != nil && list(b[k]) == nil {
			return nil, errors.New("备份格式不正确")
		}
		for _, v := range list(b[k]) {
			p := dict(v)
			id := str(p["id"])
			if !validID(id) {
				return nil, errors.New("备份含无效 ID")
			}
			if k == "profiles" {
				if str(p["name"]) == "" || dict(p["fingerprint"]) == nil {
					return nil, errors.New("环境名称或配置缺失")
				}
				if used[strings.ToLower(id)] {
					id = newID("env")
					p["id"] = id
					p["name"] = str(p["name"]) + "-导入"
				}
				used[strings.ToLower(id)] = true
			} else if find(d[k], id) != nil {
				continue
			}
			d[k] = append(list(d[k]), p)
		}
	}
	return obj{"added": len(list(b["profiles"]))}, nil
}
