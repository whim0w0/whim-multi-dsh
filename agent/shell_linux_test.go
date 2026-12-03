package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLinuxShellWithoutSandbox(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	root := t.TempDir()
	out := run(message{Project: "project", Command: `printf '%s' outside > ../outside.txt`}, root, 4096, "", false)
	if out.ExitCode == nil || *out.ExitCode != 0 {
		t.Fatalf("unexpected unsandboxed shell result: %+v", *out)
	}
	content, err := os.ReadFile(filepath.Join(root, "outside.txt"))
	if err != nil || string(content) != "outside" {
		t.Fatalf("outside file: %q, %v", content, err)
	}
}
