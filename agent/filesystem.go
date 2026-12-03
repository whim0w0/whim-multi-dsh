package main

import (
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/gorilla/websocket"
)

func fsVersion(info os.FileInfo) string {
	return fmt.Sprintf("%d:%d:%o", info.ModTime().UnixNano(), info.Size(), info.Mode().Perm())
}

func fsErrorCode(err error) string {
	if errors.Is(err, os.ErrNotExist) {
		return "FS_NOT_FOUND"
	}
	if errors.Is(err, os.ErrPermission) {
		return "FS_PERMISSION_DENIED"
	}
	message := strings.ToLower(err.Error())
	if strings.Contains(message, "outside the configured agent data root") || strings.Contains(message, "escapes selected project") || strings.Contains(message, "symbolic link") || strings.Contains(message, "invalid relative sync path") {
		return "FS_PERMISSION_DENIED"
	}
	if strings.Contains(message, "not a directory") || strings.Contains(message, "parent path is not a directory") {
		return "FS_NOT_DIRECTORY"
	}
	return "FS_IO_ERROR"
}

func filesystemInfo(path string, follow bool) (*fsInfo, error) {
	var info os.FileInfo
	var err error
	if follow {
		info, err = os.Stat(path)
	} else {
		info, err = os.Lstat(path)
	}
	if os.IsNotExist(err) || errors.Is(err, syscall.ENOTDIR) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	typeName := "other"
	if info.Mode()&os.ModeSymlink != 0 {
		typeName = "symlink"
	} else if info.Mode().IsRegular() {
		typeName = "file"
	} else if info.IsDir() {
		typeName = "directory"
	}
	return &fsInfo{Version: fsVersion(info), Type: typeName, Size: info.Size()}, nil
}

func fsPathError(m message, responseType string, err error) message {
	return message{Type: responseType, ID: m.ID, Error: err.Error(), Code: fsErrorCode(err)}
}

func logFileAction(action string, m message, status, detail string) {
	log.Printf("action=%s project=%q path=%q status=%s detail=%q", action, m.Project, filepath.ToSlash(m.Path), status, detail)
}

func resolveFilesystemPath(m message, root string) message {
	project, projectDir, target, err := fsPathExisting(root, m.Project, m.Path, false)
	if err != nil {
		return fsPathError(m, "fs-resolved", err)
	}
	relative, err := filepath.Rel(projectDir, target)
	if err != nil {
		return fsPathError(m, "fs-resolved", err)
	}
	if relative == "." {
		relative = ""
	}
	return message{Type: "fs-resolved", ID: m.ID, Project: project, Path: filepath.ToSlash(relative), ProjectRoot: projectDir, RemotePath: target}
}

func filesystemStat(m message, root string) message {
	project, _, target, err := fsPathExisting(root, m.Project, m.Path, false)
	if os.IsNotExist(err) {
		return message{Type: "fs-stat-result", ID: m.ID}
	}
	if err != nil {
		return fsPathError(m, "fs-stat-result", err)
	}
	_ = project
	info, err := filesystemInfo(target, true)
	if err != nil {
		return fsPathError(m, "fs-stat-result", err)
	}
	return message{Type: "fs-stat-result", ID: m.ID, Info: info}
}

func filesystemLstat(m message, root string) message {
	_, _, target, err := fsPathExisting(root, m.Project, m.Path, true)
	if os.IsNotExist(err) {
		return message{Type: "fs-lstat-result", ID: m.ID}
	}
	if err != nil {
		return fsPathError(m, "fs-lstat-result", err)
	}
	info, err := filesystemInfo(target, false)
	if err != nil {
		return fsPathError(m, "fs-lstat-result", err)
	}
	return message{Type: "fs-lstat-result", ID: m.ID, Info: info}
}

func filesystemList(m message, root string) message {
	_, _, target, err := fsPathExisting(root, m.Project, m.Path, false)
	if err != nil {
		return fsPathError(m, "fs-list-result", err)
	}
	info, err := os.Stat(target)
	if err != nil {
		return fsPathError(m, "fs-list-result", err)
	}
	if !info.IsDir() {
		return message{Type: "fs-list-result", ID: m.ID, Error: "path is not a directory", Code: "FS_NOT_DIRECTORY"}
	}
	children, err := os.ReadDir(target)
	if err != nil {
		return fsPathError(m, "fs-list-result", err)
	}
	entries := make([]fsEntry, 0, len(children))
	for _, child := range children {
		full := filepath.Join(target, child.Name())
		childInfo, statErr := os.Lstat(full)
		if statErr != nil {
			if os.IsNotExist(statErr) {
				continue
			}
			return fsPathError(m, "fs-list-result", statErr)
		}
		childType := "other"
		if childInfo.Mode().IsRegular() {
			childType = "file"
		} else if childInfo.IsDir() {
			childType = "directory"
		}
		entry := fsEntry{Name: child.Name(), Type: childType, Path: full, Version: fsVersion(childInfo)}
		if childType == "file" {
			entry.Size = childInfo.Size()
		}
		entries = append(entries, entry)
	}
	return message{Type: "fs-list-result", ID: m.ID, Entries: entries}
}

func filesystemRead(m message, root string, conn *websocket.Conn) (retErr error) {
	status, code := "failed", ""
	bytesRead := int64(0)
	defer func() {
		log.Printf("action=read-file project=%q path=%q status=%s bytes=%d code=%q", m.Project, filepath.ToSlash(m.Path), status, bytesRead, code)
	}()
	fail := func(response message) error {
		code = response.Code
		return conn.WriteJSON(response)
	}
	_, _, target, err := fsPathExisting(root, m.Project, m.Path, false)
	if err != nil {
		return fail(fsPathError(m, "fs-read-error", err))
	}
	info, err := os.Stat(target)
	if err != nil {
		return fail(fsPathError(m, "fs-read-error", err))
	}
	if !info.Mode().IsRegular() {
		return fail(message{Type: "fs-read-error", ID: m.ID, Error: "path is not a regular file", Code: "FS_NOT_REGULAR_FILE"})
	}
	if m.Range && (m.Offset < 0 || m.Length < 0) {
		return fail(message{Type: "fs-read-error", ID: m.ID, Error: "invalid byte range", Code: "FS_IO_ERROR"})
	}
	file, err := os.Open(target)
	if err != nil {
		return fail(fsPathError(m, "fs-read-error", err))
	}
	defer file.Close()
	if m.Range {
		if _, err = file.Seek(m.Offset, io.SeekStart); err != nil {
			return fail(fsPathError(m, "fs-read-error", err))
		}
	}
	buffer := make([]byte, 192*1024)
	remaining := m.Length
	for {
		readBuffer := buffer
		if m.Range {
			if remaining == 0 {
				retErr = conn.WriteJSON(message{Type: "fs-read-end", ID: m.ID})
				if retErr == nil {
					status = "success"
				}
				return retErr
			}
			if remaining < int64(len(readBuffer)) {
				readBuffer = readBuffer[:int(remaining)]
			}
		}
		n, readErr := file.Read(readBuffer)
		if n > 0 {
			if writeErr := conn.WriteJSON(message{Type: "fs-read-chunk", ID: m.ID, Data: base64.StdEncoding.EncodeToString(buffer[:n])}); writeErr != nil {
				return writeErr
			}
			bytesRead += int64(n)
			if m.Range {
				remaining -= int64(n)
			}
		}
		if readErr == io.EOF {
			retErr = conn.WriteJSON(message{Type: "fs-read-end", ID: m.ID})
			if retErr == nil {
				status = "success"
			}
			return retErr
		}
		if readErr != nil {
			return fail(fsPathError(m, "fs-read-error", readErr))
		}
	}
}
