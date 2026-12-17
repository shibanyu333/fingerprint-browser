package main

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"
)

// One private pipe to the browser adapters. Calls may finish out of order:
// a pending capture-wait must never block a stop, status or tab operation.
type driver struct {
	cmd     *exec.Cmd
	in      io.WriteCloser
	send    sync.Mutex
	mu      sync.Mutex
	seq     uint64
	pending map[uint64]chan reply
	done    chan struct{}
}

type reply struct {
	ID     uint64
	Result obj
	Error  string
	Status int
}

type apiError struct {
	status  int
	message string
}

func (e apiError) Error() string { return e.message }

func startDriver() (*driver, error) {
	cmd := exec.Command(first(os.Getenv("FPB_NODE"), "node"), "server/driver.js")
	cmd.Stderr = os.Stderr
	// The manager handles terminal signals and drains the driver through stdin.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		return nil, err
	}
	d := &driver{cmd: cmd, in: in, pending: make(map[uint64]chan reply), done: make(chan struct{})}
	go func() {
		dec := json.NewDecoder(out)
		dec.UseNumber()
		for {
			var r reply
			if dec.Decode(&r) != nil {
				break
			}
			d.mu.Lock()
			if ch := d.pending[r.ID]; ch != nil {
				ch <- r
			}
			d.mu.Unlock()
		}
		close(d.done)
		cmd.Wait()
	}()
	return d, nil
}

func (d *driver) call(op string, args obj) (obj, error) {
	ch := make(chan reply, 1)
	d.mu.Lock()
	d.seq++
	id := d.seq
	d.pending[id] = ch
	d.mu.Unlock()
	defer func() { d.mu.Lock(); delete(d.pending, id); d.mu.Unlock() }()
	d.send.Lock()
	err := json.NewEncoder(d.in).Encode(obj{"id": id, "op": op, "args": args})
	d.send.Unlock()
	if err != nil {
		return nil, err
	}
	select {
	case r := <-ch:
		if r.Error != "" {
			if r.Status < 400 || r.Status > 599 {
				r.Status = 400
			}
			return nil, apiError{r.Status, r.Error}
		}
		return r.Result, nil
	case <-d.done:
		return nil, errors.New("浏览器适配器已退出")
	case <-time.After(180 * time.Second):
		return nil, apiError{504, "浏览器操作超时"}
	}
}

func (d *driver) stop() {
	d.in.Close()
	select {
	case <-d.done:
	case <-time.After(12 * time.Second):
		d.cmd.Process.Kill()
	}
}
