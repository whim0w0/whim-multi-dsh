package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"unicode/utf8"
)

func beginFilesystemWrite(m message, root string, incoming map[string]*incomingFile) message {
	ready := message{Type: "fs-write-ready", ID: m.ID}
	if m.ID == "" || len(m.ID) > 80 || strings.ContainsAny(m.ID, `/\\`) {
		ready.Error, ready.Code = "invalid filesystem write id", "FS_IO_ERROR"
		return ready
	}
	project, projectDir, target, err := fsPath(root, m.Project, m.Path, false)
	if err != nil {
		ready.Error, ready.Code = err.Error(), fsErrorCode(err)
		return ready
	}
	if m.Size < 0 || m.Size > (1<<40) || len(m.SHA256) != 64 {
		ready.Error, ready.Code = "invalid file size or SHA-256", "FS_IO_ERROR"
		return ready
	}
	if _, err := hex.DecodeString(m.SHA256); err != nil {
		ready.Error, ready.Code = "invalid file size or SHA-256", "FS_IO_ERROR"
		return ready
	}
	if m.Intent != "" && m.Intent != "createIfAbsent" && m.Intent != "replaceIfVersion" {
		ready.Error, ready.Code = "invalid write intent", "FS_IO_ERROR"
		return ready
	}
	if m.Intent == "replaceIfVersion" && m.Version == "" {
		ready.Error, ready.Code = "replaceIfVersion requires a version", "FS_IO_ERROR"
		return ready
	}
	if _, err := os.Lstat(filepath.Dir(target)); err != nil {
		ready.Error, ready.Code = err.Error(), fsErrorCode(err)
		return ready
	}
	mode := os.FileMode(0644)
	if info, statErr := os.Lstat(target); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 || info.IsDir() || !info.Mode().IsRegular() {
			ready.Error, ready.Code = "write target is not a regular file", "FS_NOT_REGULAR_FILE"
			return ready
		}
		mode = info.Mode().Perm()
	} else if !os.IsNotExist(statErr) {
		ready.Error, ready.Code = statErr.Error(), fsErrorCode(statErr)
		return ready
	}
	_ = project
	temp := filepath.Join(filepath.Dir(target), ".whim-write-"+m.ID+".tmp")
	f, err := os.OpenFile(temp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		ready.Error, ready.Code = err.Error(), fsErrorCode(err)
		return ready
	}
	incoming[m.ID] = &incomingFile{projectDir: projectDir, relative: filepath.ToSlash(m.Path), target: target, temp: temp, file: f, size: m.Size, mode: mode, expected: strings.ToLower(m.SHA256), hash: sha256.New(), fsWrite: true, intent: m.Intent, version: m.Version}
	return ready
}

func finishFilesystemWrite(m message, incoming map[string]*incomingFile) (result message) {
	result = message{Type: "fs-write-result", ID: m.ID}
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
		if status == "success" && result.Write != nil {
			detail = fmt.Sprintf("operation=%s bytes=%d", result.Write.Operation, byteCount)
		}
		log.Printf("action=write-file project=%q path=%q status=%s detail=%q", project, relative, status, detail)
	}()
	delete(incoming, m.ID)
	if state == nil || !state.fsWrite {
		result.Error, result.Code = "no active filesystem write", "FS_IO_ERROR"
		return result
	}
	if err := state.file.Close(); state.err == nil && err != nil {
		state.err = err
	}
	if state.err == nil && state.received != state.size {
		state.err = fmt.Errorf("received %d of %d bytes", state.received, state.size)
	}
	if state.err == nil && hex.EncodeToString(state.hash.Sum(nil)) != state.expected {
		state.err = fmt.Errorf("SHA-256 mismatch while receiving file")
	}
	if state.err != nil {
		_ = os.Remove(state.temp)
		result.Error, result.Code = state.err.Error(), fsErrorCode(state.err)
		return result
	}
	existing, statErr := os.Lstat(state.target)
	if statErr != nil && !os.IsNotExist(statErr) {
		_ = os.Remove(state.temp)
		result.Error, result.Code = statErr.Error(), fsErrorCode(statErr)
		return result
	}
	exists := statErr == nil
	if exists && (existing.Mode()&os.ModeSymlink != 0 || !existing.Mode().IsRegular()) {
		_ = os.Remove(state.temp)
		result.Error, result.Code = "write target is not a regular file", "FS_NOT_REGULAR_FILE"
		return result
	}
	if state.intent == "createIfAbsent" && exists {
		_ = os.Remove(state.temp)
		result.Error, result.Code = "cannot overwrite a file without first reading it", "FS_NOT_OBSERVED"
		return result
	}
	if state.intent == "replaceIfVersion" && (!exists || fsVersion(existing) != state.version) {
		_ = os.Remove(state.temp)
		result.Error, result.Code = "file changed since it was read", "FS_STALE_VERSION"
		return result
	}
	if exists {
		state.mode = existing.Mode().Perm()
	}
	if err := os.Chmod(state.temp, state.mode); err != nil {
		_ = os.Remove(state.temp)
		result.Error, result.Code = err.Error(), fsErrorCode(err)
		return result
	}
	var before *string
	if exists && existing.Size() < 256*1024 {
		if contentBytes, readErr := os.ReadFile(state.target); readErr == nil && !bytes.Contains(contentBytes, []byte{0}) && utf8.Valid(contentBytes) {
			value := strings.ReplaceAll(string(contentBytes), "\r\n", "\n")
			before = &value
		}
	}
	// Recheck just before publication, then use a no-replace hard-link for guarded creates.
	current, currentErr := os.Lstat(state.target)
	if currentErr != nil && !os.IsNotExist(currentErr) {
		_ = os.Remove(state.temp)
		result.Error, result.Code = currentErr.Error(), fsErrorCode(currentErr)
		return result
	}
	currentExists := currentErr == nil
	if state.intent == "createIfAbsent" && currentExists {
		_ = os.Remove(state.temp)
		result.Error, result.Code = "cannot overwrite a file without first reading it", "FS_NOT_OBSERVED"
		return result
	}
	if state.intent == "replaceIfVersion" && (!currentExists || fsVersion(current) != state.version) {
		_ = os.Remove(state.temp)
		result.Error, result.Code = "file changed since it was read", "FS_STALE_VERSION"
		return result
	}
	var publishErr error
	if state.intent == "createIfAbsent" {
		publishErr = os.Link(state.temp, state.target)
		_ = os.Remove(state.temp)
	} else {
		publishErr = os.Rename(state.temp, state.target)
		if publishErr != nil && runtime.GOOS == "windows" && currentExists {
			if removeErr := os.Remove(state.target); removeErr == nil {
				publishErr = os.Rename(state.temp, state.target)
			}
		}
	}
	if publishErr != nil {
		_ = os.Remove(state.temp)
		if state.intent == "createIfAbsent" && os.IsExist(publishErr) {
			result.Error, result.Code = "cannot overwrite a file without first reading it", "FS_NOT_OBSERVED"
		} else {
			result.Error, result.Code = publishErr.Error(), fsErrorCode(publishErr)
		}
		return result
	}
	updated, err := os.Stat(state.target)
	if err != nil {
		result.Error, result.Code = err.Error(), fsErrorCode(err)
		return result
	}
	operation := "create"
	if exists {
		operation = "update"
	}
	result.Write = &fsWriteOutcome{Operation: operation, Version: fsVersion(updated), Before: before}
	status = "success"
	return result
}

func normalizeEditText(value string) string { return strings.ReplaceAll(value, "\r\n", "\n") }

func filesystemEdit(m message, root string) message {
	_, _, target, err := fsPath(root, m.Project, m.Path, false)
	if err != nil {
		return fsPathError(m, "fs-edit-result", err)
	}
	info, err := os.Lstat(target)
	if err != nil {
		return fsPathError(m, "fs-edit-result", err)
	}
	if !info.Mode().IsRegular() {
		return message{Type: "fs-edit-result", ID: m.ID, Error: "edit target is not a regular file", Code: "FS_NOT_REGULAR_FILE"}
	}
	if m.Version != "" && fsVersion(info) != m.Version {
		return message{Type: "fs-edit-result", ID: m.ID, Error: "file changed since it was read", Code: "FS_STALE_VERSION"}
	}
	raw, err := os.ReadFile(target)
	if err != nil {
		return fsPathError(m, "fs-edit-result", err)
	}
	if bytes.Contains(raw, []byte{0}) || !utf8.Valid(raw) {
		return message{Type: "fs-edit-result", ID: m.ID, Error: "edit target is not UTF-8 text", Code: "FS_NOT_TEXT"}
	}
	original := string(raw)
	before := normalizeEditText(original)
	oldText := normalizeEditText(m.OldString)
	newText := normalizeEditText(m.NewString)
	if oldText == "" {
		return message{Type: "fs-edit-result", ID: m.ID, Error: "old_string must be non-empty", Code: "FS_EDIT_NOT_FOUND"}
	}
	count := strings.Count(before, oldText)
	if count == 0 {
		return message{Type: "fs-edit-result", ID: m.ID, Error: "old_string was not found", Code: "FS_EDIT_NOT_FOUND"}
	}
	if count > 1 && !m.ReplaceAll {
		return message{Type: "fs-edit-result", ID: m.ID, Error: fmt.Sprintf("old_string matched %d times; provide a more specific old_string or set replace_all to true", count), Code: "FS_AMBIGUOUS_EDIT"}
	}
	after := strings.ReplaceAll(before, oldText, newText)
	lineEndings := "LF"
	sample := original
	if len(sample) > 4096 {
		sample = sample[:4096]
	}
	crlf := strings.Count(sample, "\r\n")
	lf := strings.Count(sample, "\n") - crlf
	if crlf > lf {
		lineEndings = "CRLF"
	}
	writeContent := after
	if lineEndings == "CRLF" {
		writeContent = strings.ReplaceAll(after, "\n", "\r\n")
	}
	temp := filepath.Join(filepath.Dir(target), ".whim-edit-"+m.ID+".tmp")
	file, err := os.OpenFile(temp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return fsPathError(m, "fs-edit-result", err)
	}
	_, writeErr := file.WriteString(writeContent)
	if writeErr == nil {
		writeErr = file.Sync()
	}
	if closeErr := file.Close(); writeErr == nil {
		writeErr = closeErr
	}
	if writeErr == nil {
		writeErr = os.Chmod(temp, info.Mode().Perm())
	}
	if writeErr == nil {
		current, statErr := os.Lstat(target)
		if statErr != nil || fsVersion(current) != fsVersion(info) {
			writeErr = fmt.Errorf("file changed since it was read")
		}
	}
	if writeErr == nil {
		writeErr = os.Rename(temp, target)
	}
	if writeErr != nil {
		_ = os.Remove(temp)
		code := fsErrorCode(writeErr)
		if writeErr.Error() == "file changed since it was read" {
			code = "FS_STALE_VERSION"
		}
		return message{Type: "fs-edit-result", ID: m.ID, Error: writeErr.Error(), Code: code}
	}
	updated, err := os.Stat(target)
	if err != nil {
		return fsPathError(m, "fs-edit-result", err)
	}
	return message{Type: "fs-edit-result", ID: m.ID, Edit: &fsEditOutcome{Version: fsVersion(updated), Before: before, After: after}}
}

func filesystemDelete(m message, root string) message {
	_, _, target, err := fsPath(root, m.Project, m.Path, false)
	if err != nil {
		return fsPathError(m, "fs-delete-result", err)
	}
	info, err := os.Lstat(target)
	if err != nil {
		if os.IsNotExist(err) {
			return message{Type: "fs-delete-result", ID: m.ID, Error: "file changed since it was read", Code: "FS_STALE_VERSION"}
		}
		return fsPathError(m, "fs-delete-result", err)
	}
	if !info.Mode().IsRegular() {
		return message{Type: "fs-delete-result", ID: m.ID, Error: "delete target is not a regular file", Code: "FS_NOT_REGULAR_FILE"}
	}
	if m.Version == "" || fsVersion(info) != m.Version {
		return message{Type: "fs-delete-result", ID: m.ID, Error: "file changed since it was read", Code: "FS_STALE_VERSION"}
	}
	var before *string
	if info.Size() < 256*1024 {
		if contentBytes, readErr := os.ReadFile(target); readErr == nil && !bytes.Contains(contentBytes, []byte{0}) && utf8.Valid(contentBytes) {
			value := strings.ReplaceAll(string(contentBytes), "\r\n", "\n")
			before = &value
		}
	}
	current, err := os.Lstat(target)
	if err != nil || !current.Mode().IsRegular() || fsVersion(current) != m.Version {
		return message{Type: "fs-delete-result", ID: m.ID, Error: "file changed since it was read", Code: "FS_STALE_VERSION"}
	}
	if err = os.Remove(target); err != nil {
		return fsPathError(m, "fs-delete-result", err)
	}
	return message{Type: "fs-delete-result", ID: m.ID, Delete: &fsDeleteOutcome{Before: before}}
}
