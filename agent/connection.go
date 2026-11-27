package main

import (
	"context"
	"fmt"
	"log"
	"net/url"
	"strconv"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type agentRuntime struct {
	cfg   agentConfig
	root  string
	limit int
	mu    sync.Mutex
	stop  context.CancelFunc
	url   string
}

func (a *agentRuntime) pair(endpoint string) {
	a.mu.Lock()
	if a.url == endpoint {
		a.mu.Unlock()
		return
	}
	if a.stop != nil {
		a.stop()
	}
	ctx, cancel := context.WithCancel(context.Background())
	a.stop = cancel
	a.url = endpoint
	a.mu.Unlock()
	go a.connectionLoop(ctx, endpoint)
}

func (a *agentRuntime) connectionLoop(ctx context.Context, endpoint string) {
	log.Printf("paired with DSH broker %s as node %s", endpoint, a.cfg.Node)
	for {
		err := connect(ctx, endpoint, a.cfg.Token, a.cfg.Node, a.root, a.limit)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			log.Printf("connection ended: %v", err)
		}
		timer := time.NewTimer(2 * time.Second)
		select {
		case <-ctx.Done():
			if !timer.Stop() {
				<-timer.C
			}
			return
		case <-timer.C:
		}
	}
}

func connect(ctx context.Context, endpoint, token, node string, root string, limit int) error {
	u, err := url.Parse(endpoint)
	if err != nil {
		return err
	}
	header := map[string][]string{}
	conn, _, err := websocket.DefaultDialer.DialContext(ctx, u.String(), header)
	if err != nil {
		return err
	}
	defer conn.Close()
	closed := make(chan struct{})
	defer close(closed)
	go func() {
		select {
		case <-ctx.Done():
			_ = conn.Close()
		case <-closed:
		}
	}()
	conn.SetReadLimit(8 << 20)
	if err = conn.WriteJSON(message{Type: "agent", Token: token, Node: node}); err != nil {
		return err
	}
	incoming := map[string]*incomingFile{}
	defer cleanupIncoming(incoming)
	for {
		var m message
		if err = conn.ReadJSON(&m); err != nil {
			return err
		}
		if m.ID == "" {
			continue
		}
		switch m.Type {
		case "exec":
			res := run(m, root, limit)
			status, exitCode := "failed", "unknown"
			if res.ExitCode != nil {
				exitCode = strconv.Itoa(*res.ExitCode)
				if *res.ExitCode == 0 && !res.TimedOut {
					status = "success"
				}
			}
			log.Printf("action=shell project=%q workdir=%q command=%q status=%s exit_code=%s timed_out=%t", m.Project, m.Workdir, m.Command, status, exitCode, res.TimedOut)
			if err = conn.WriteJSON(message{Type: "result", ID: m.ID, Result: res}); err != nil {
				return err
			}
		case "sync-start":
			ready := beginSync(m, root, incoming)
			if ready.Error != "" {
				logFileAction("sync-file", m, "failed", ready.Error)
			} else if ready.Skip {
				logFileAction("sync-file", m, "skipped", "destination already matches source")
			} else {
				logFileAction("sync-file", m, "started", fmt.Sprintf("bytes=%d", m.Size))
			}
			if err = conn.WriteJSON(ready); err != nil {
				return err
			}
		case "sync-chunk":
			appendSyncChunk(m, incoming)
		case "sync-end":
			if err = conn.WriteJSON(finishSync(m, incoming)); err != nil {
				return err
			}
		case "fs-resolve":
			if err = conn.WriteJSON(resolveFilesystemPath(m, root)); err != nil {
				return err
			}
		case "fs-stat":
			if err = conn.WriteJSON(filesystemStat(m, root)); err != nil {
				return err
			}
		case "fs-lstat":
			if err = conn.WriteJSON(filesystemLstat(m, root)); err != nil {
				return err
			}
		case "fs-list":
			response := filesystemList(m, root)
			status, detail := "success", fmt.Sprintf("entries=%d", len(response.Entries))
			if response.Error != "" {
				status, detail = "failed", response.Error
			}
			logFileAction("list-directory", m, status, detail)
			if err = conn.WriteJSON(response); err != nil {
				return err
			}
		case "fs-read":
			if err = filesystemRead(m, root, conn); err != nil {
				return err
			}
		case "fs-write-start":
			ready := beginFilesystemWrite(m, root, incoming)
			if ready.Error != "" {
				logFileAction("write-file", m, "failed", ready.Error)
			} else {
				logFileAction("write-file", m, "started", fmt.Sprintf("bytes=%d", m.Size))
			}
			if err = conn.WriteJSON(ready); err != nil {
				return err
			}
		case "fs-write-chunk":
			appendSyncChunk(m, incoming)
		case "fs-write-end":
			if err = conn.WriteJSON(finishFilesystemWrite(m, incoming)); err != nil {
				return err
			}
		case "fs-delete":
			response := filesystemDelete(m, root)
			status, detail := "success", "deleted"
			if response.Error != "" {
				status, detail = "failed", response.Error
			}
			logFileAction("delete-file", m, status, detail)
			if err = conn.WriteJSON(response); err != nil {
				return err
			}
		}
	}
}
