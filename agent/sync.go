package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"hash"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
)

type incomingFile struct {
	projectDir string
	relative   string
	target     string
	temp       string
	file       *os.File
	size       int64
	mode       os.FileMode
	expected   string
	received   int64
	hash       hash.Hash
	err        error
	fsWrite    bool
	intent     string
	version    string
}

func hashFile(filename string) (string, int64, error) {
	f, err := os.Open(filename)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	size, err := io.Copy(h, f)
	return hex.EncodeToString(h.Sum(nil)), size, err
}

func beginSync(m message, root string, incoming map[string]*incomingFile) message {
	ready := message{Type: "sync-ready", ID: m.ID}
	if m.ID == "" || len(m.ID) > 80 || strings.ContainsAny(m.ID, `/\\`) {
		ready.Error = "invalid sync id"
		return ready
	}
	projectDir, err := projectDirectory(root, m.Project, true)
	if err != nil {
		ready.Error = err.Error()
		return ready
	}
	relative, err := safeRelativeFile(m.Path)
	if err != nil {
		ready.Error = err.Error()
		return ready
	}
	target, err := safeSyncTarget(projectDir, relative, true)
	if err != nil {
		ready.Error = err.Error()
		return ready
	}
	if m.Size < 0 || len(m.SHA256) != 64 {
		ready.Error = "invalid file size or SHA-256"
		return ready
	}
	if _, err := hex.DecodeString(m.SHA256); err != nil {
		ready.Error = "invalid file size or SHA-256"
		return ready
	}
	mode := os.FileMode(m.Mode & 0777)
	if mode == 0 {
		mode = 0644
	}
	if info, statErr := os.Lstat(target); statErr == nil && info.Mode().IsRegular() {
		digest, size, hashErr := hashFile(target)
		if hashErr == nil && size == m.Size && info.Mode().Perm() == mode && strings.EqualFold(digest, m.SHA256) {
			ready.Skip = true
			return ready
		}
	}
	temp := filepath.Join(filepath.Dir(target), ".whim-sync-"+m.ID+".tmp")
	f, err := os.OpenFile(temp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		ready.Error = err.Error()
		return ready
	}
	incoming[m.ID] = &incomingFile{projectDir: projectDir, relative: relative, target: target, temp: temp, file: f, size: m.Size, mode: mode, expected: strings.ToLower(m.SHA256), hash: sha256.New()}
	return ready
}

func appendSyncChunk(m message, incoming map[string]*incomingFile) {
	state := incoming[m.ID]
	if state == nil || state.err != nil {
		return
	}
	chunk, err := base64.StdEncoding.DecodeString(m.Data)
	if err != nil {
		state.err = err
		return
	}
	if state.received+int64(len(chunk)) > state.size {
		state.err = fmt.Errorf("received more bytes than declared")
		return
	}
	n, err := state.file.Write(chunk)
	state.received += int64(n)
	_, _ = state.hash.Write(chunk[:n])
	if err != nil {
		state.err = err
	} else if n != len(chunk) {
		state.err = io.ErrShortWrite
	}
}

func finishSync(m message, incoming map[string]*incomingFile) (result message) {
	result = message{Type: "sync-result", ID: m.ID}
	state := incoming[m.ID]
	project, relative := "", ""
	byteCount := int64(0)
	if state != nil {
		project = filepath.Base(state.projectDir)
		relative = filepath.ToSlash(state.relative)
		byteCount = state.size
	}
	status := "failed"
	defer func() {
		detail := result.Error
		if status == "success" {
			detail = fmt.Sprintf("bytes=%d", byteCount)
		}
		log.Printf("action=sync-file project=%q path=%q status=%s detail=%q", project, relative, status, detail)
	}()
	delete(incoming, m.ID)
	if state == nil {
		result.Error = "no active transfer for sync id"
		return result
	}
	if err := state.file.Close(); state.err == nil && err != nil {
		state.err = err
	}
	if state.err == nil {
		state.err = os.Chmod(state.temp, state.mode)
	}
	if state.err == nil && state.received != state.size {
		state.err = fmt.Errorf("received %d of %d bytes", state.received, state.size)
	}
	if state.err == nil && hex.EncodeToString(state.hash.Sum(nil)) != state.expected {
		state.err = fmt.Errorf("SHA-256 mismatch while receiving file")
	}
	if state.err != nil {
		_ = os.Remove(state.temp)
		result.Error = state.err.Error()
		return result
	}
	target, err := safeSyncTarget(state.projectDir, state.relative, false)
	if err != nil || target != state.target {
		_ = os.Remove(state.temp)
		if err != nil {
			result.Error = err.Error()
		} else {
			result.Error = "sync destination changed during transfer"
		}
		return result
	}
	renameErr := os.Rename(state.temp, state.target)
	if renameErr != nil {
		if info, statErr := os.Lstat(state.target); statErr == nil && info.Mode().IsRegular() {
			if removeErr := os.Remove(state.target); removeErr == nil {
				renameErr = os.Rename(state.temp, state.target)
			}
		}
	}
	if renameErr != nil {
		_ = os.Remove(state.temp)
		result.Error = renameErr.Error()
		return result
	}
	result.Bytes = state.received
	status = "success"
	return result
}

func cleanupIncoming(incoming map[string]*incomingFile) {
	for id, state := range incoming {
		_ = state.file.Close()
		_ = os.Remove(state.temp)
		action := "sync-file"
		if state.fsWrite {
			action = "write-file"
		}
		log.Printf("action=%s project=%q path=%q status=aborted detail=%q", action, filepath.Base(state.projectDir), filepath.ToSlash(state.relative), "connection closed before publication")
		delete(incoming, id)
	}
}
