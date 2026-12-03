package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestReadOnlyFilesystemProbesDoNotCreateProject(t *testing.T) {
	root := t.TempDir()
	project := "unlisted-project"
	projectPath := filepath.Join(root, project)
	request := message{Project: project}

	if result := filesystemStat(request, root); result.Error != "" || result.Info != nil {
		t.Fatalf("missing project stat should report absent without error: %+v", result)
	}
	if result := filesystemLstat(request, root); result.Error != "" || result.Info != nil {
		t.Fatalf("missing project lstat should report absent without error: %+v", result)
	}
	if result := filesystemList(request, root); result.Code != "FS_NOT_FOUND" {
		t.Fatalf("missing project list should return FS_NOT_FOUND: %+v", result)
	}
	if _, err := os.Stat(projectPath); !os.IsNotExist(err) {
		t.Fatalf("read-only probes created %s: %v", projectPath, err)
	}
}

func TestFilesystemResolveOnlyCreatesProjectOnWrite(t *testing.T) {
	root := t.TempDir()
	project := "actual-project"
	projectPath := filepath.Join(root, project)
	result := resolveFilesystemPath(message{Project: project, Path: "new.txt"}, root)
	if result.Error != "" || result.Project != project || result.RemotePath != filepath.Join(projectPath, "new.txt") {
		t.Fatalf("resolve failed: %+v", result)
	}
	if _, err := os.Stat(projectPath); !os.IsNotExist(err) {
		t.Fatalf("resolve created an empty project: %v", err)
	}
	if _, _, _, err := fsPath(root, project, "new.txt", false); err != nil {
		t.Fatalf("explicit write path failed: %v", err)
	}
	if info, err := os.Stat(projectPath); err != nil || !info.IsDir() {
		t.Fatalf("write path did not create project: %v", err)
	}
}
