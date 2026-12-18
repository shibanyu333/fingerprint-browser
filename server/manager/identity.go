package main

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

var validColor = regexp.MustCompile("^#[0-9a-f]{6}$")
var palette = [...]int{0x6854c4, 0xbd4e28, 0x2874aa, 0xba4679, 0x986a15, 0x484f9f, 0xaa393f, 0x377f96, 0x965397}

// The number belongs to the profile, never to the current table position.
// Reserve identities in the trash too. Old files are upgraded in memory only
// until the next successful configuration write.
func assignIdentities(db obj) {
	profiles := make([]obj, 0, len(list(db["profiles"]))+len(list(db["deletedProfiles"])))
	for _, v := range list(db["deletedProfiles"]) {
		profiles = append(profiles, dict(dict(v)["profile"]))
	}
	for _, v := range list(db["profiles"]) {
		profiles = append(profiles, dict(v))
	}
	numbers := make(map[int]bool)
	colors := make(map[string]bool)
	next := max(1, num(db["nextProfileNumber"], 1))
	if next > 999999999 {
		next = 1
	}
	for _, p := range profiles {
		n := num(p["profileNumber"], 0)
		if n < 1 || n > 999999999 || numbers[n] {
			delete(p, "profileNumber")
		} else {
			p["profileNumber"] = json.Number(strconv.Itoa(n))
			numbers[n] = true
			if n < 999999999 {
				next = max(next, n+1)
			}
		}
		color := strings.ToLower(str(p["iconColor"]))
		if !validColor.MatchString(color) || colors[color] {
			delete(p, "iconColor")
		} else {
			colors[color] = true
		}
	}
	lane := 0
	for _, p := range profiles {
		if p["profileNumber"] == nil {
			for numbers[next] || next > 999999999 {
				if next >= 999999999 {
					next = 1
				} else {
					next++
				}
			}
			numbers[next] = true
			p["profileNumber"] = json.Number(strconv.Itoa(next))
			next++
		}
		for p["iconColor"] == nil {
			// Same palette as web/identity.js.
			c := fmt.Sprintf("#%06x", (palette[lane%len(palette)]+(lane/len(palette))*0x030507)&0xffffff)
			lane++
			if !colors[c] {
				p["iconColor"] = c
				colors[c] = true
			}
		}
	}
	db["nextProfileNumber"] = next
}
