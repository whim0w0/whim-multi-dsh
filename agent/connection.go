package main

import (
	"fmt"
	"log"
	"strconv"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type agentRuntime struct {
	cfg     agentConfig
	root    string
	limit   int
	relayMu sync.Mutex
}

func (a *agentRuntime) serveRelay(conn *websocket.Conn) error {
	root, limit := a.root, a.limit
	var err error
	incoming := map[string]*incomingFile{}
	defer cleanupIncoming(incoming)
	for {
		// Start the idle timeout after the previous operation, which may run for minutes.
		if err = conn.SetReadDeadline(time.Now().Add(relayReadTimeout)); err != nil {
			return err
		}
		var m message
		if err = conn.ReadJSON(&m); err != nil {
			return err
		}
		if m.ID == "" {
			continue
		}
		switch m.Type {
		case "exec":
			res := run(m, root, limit, a.cfg.WindowsShell, a.cfg.IsSandbox)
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
