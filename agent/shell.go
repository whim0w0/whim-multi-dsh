package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

type limitedBuffer struct {
	b         bytes.Buffer
	limit     int
	truncated bool
}

func (w *limitedBuffer) Write(p []byte) (int, error) {
	n := len(p)
	if w.b.Len()+n > w.limit {
		keep := w.limit - w.b.Len()
		if keep > 0 {
			_, _ = w.b.Write(p[:keep])
		}
		w.truncated = true
		return n, nil
	}
	return w.b.Write(p)
}

func run(m message, root string, limit int) *result {
	out := &result{Stdout: "", Stderr: "", Cwd: root}
	project, err := projectDirectory(root, m.Project, true)
	if err != nil {
		out.Stderr = fmt.Sprintf("project folder %q is unavailable under agent data root: %v", m.Project, err)
		return out
	}
	requested := project
	if m.Workdir != "" {
		if filepath.IsAbs(m.Workdir) {
			requested = m.Workdir
		} else {
			requested = filepath.Join(project, m.Workdir)
		}
	}
	cwd, err := filepath.EvalSymlinks(requested)
	if err != nil {
		out.Stderr = err.Error()
		return out
	}
	if !within(project, cwd) {
		out.Stderr = "workdir escapes selected DSH project folder"
		return out
	}
	info, err := os.Stat(cwd)
	if err != nil || !info.IsDir() {
		out.Stderr = "workdir is not a directory"
		return out
	}
	out.Cwd = cwd
	timeout := m.TimeoutMS
	if timeout < 1000 {
		timeout = 120000
	}
	if timeout > 600000 {
		timeout = 600000
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeout)*time.Millisecond)
	defer cancel()
	cmd, err := sandboxedShellCommand(ctx, project, cwd, m.Command)
	if err != nil {
		out.Stderr = err.Error()
		return out
	}
	cmd.Stdin = nil
	stdout := &limitedBuffer{limit: limit}
	stderr := &limitedBuffer{limit: limit}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	err = cmd.Run()
	out.Stdout = stdout.b.String()
	out.Stderr = stderr.b.String()
	out.Truncated = stdout.truncated || stderr.truncated
	if ctx.Err() == context.DeadlineExceeded {
		out.TimedOut = true
		out.Stderr += "\n[whim-multi-dsh: timed out]"
	}
	if err == nil {
		code := 0
		out.ExitCode = &code
		return out
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		code := ee.ExitCode()
		out.ExitCode = &code
		return out
	}
	out.Stderr += err.Error()
	return out
}

// sandboxedShellCommand runs a command with the selected project mounted as the
// only writable host directory. Linux requires bubblewrap; unsupported systems
// fail closed instead of silently running an unrestricted shell.
func sandboxedShellCommand(ctx context.Context, project, cwd, command string) (*exec.Cmd, error) {
	if runtime.GOOS != "linux" {
		return nil, fmt.Errorf("strict shell filesystem isolation is currently supported on Linux only; command was blocked")
	}
	bwrap, err := exec.LookPath("bwrap")
	if err != nil {
		return nil, fmt.Errorf("strict shell filesystem isolation requires bubblewrap (bwrap); command was blocked")
	}
	if _, err := os.Stat("/usr/bin"); err != nil {
		return nil, fmt.Errorf("cannot create shell sandbox: /usr/bin is unavailable: %w", err)
	}
	if _, err := os.Stat("/etc"); err != nil {
		return nil, fmt.Errorf("cannot create shell sandbox: /etc is unavailable: %w", err)
	}

	shell, err := exec.LookPath(env("SHELL", "/bin/bash"))
	if err != nil {
		return nil, fmt.Errorf("cannot find shell executable: %w", err)
	}
	shell, err = filepath.EvalSymlinks(shell)
	if err != nil {
		return nil, fmt.Errorf("cannot resolve shell executable: %w", err)
	}
	if !within("/usr", shell) {
		return nil, fmt.Errorf("shell executable must be under /usr to run in the filesystem sandbox")
	}

	workdir, err := filepath.Rel(project, cwd)
	if err != nil || workdir == ".." || strings.HasPrefix(workdir, ".."+string(filepath.Separator)) || filepath.IsAbs(workdir) {
		return nil, fmt.Errorf("workdir escapes selected DSH project folder")
	}
	sandboxWorkdir := "/workspace"
	if workdir != "." {
		sandboxWorkdir = filepath.Join(sandboxWorkdir, workdir)
	}
	sandboxShell := filepath.Join("/usr", strings.TrimPrefix(shell, "/usr/"))

	args := []string{
		"--die-with-parent", "--new-session", "--unshare-all", "--unshare-user", "--share-net", "--disable-userns",
		"--ro-bind", "/usr", "/usr",
		"--dir", "/etc",
	}
	// Only expose the project and the read-only runtime files needed to start
	// common Linux shells and tools. Other host directories (home, /mnt, /var,
	// and sibling projects) are absent from the command's mount namespace.
	for _, systemFile := range []string{"/etc/ld.so.cache", "/etc/hosts", "/etc/resolv.conf", "/etc/nsswitch.conf", "/etc/ssl/certs"} {
		if _, statErr := os.Stat(systemFile); statErr != nil {
			continue
		}
		if info, statErr := os.Stat(systemFile); statErr == nil && info.IsDir() {
			parent := filepath.Dir(systemFile)
			if parent != "/etc" {
				args = append(args, "--dir", parent)
			}
		}
		args = append(args, "--ro-bind", systemFile, systemFile)
	}
	for _, libDir := range []string{"/usr/lib", "/usr/lib64"} {
		if _, statErr := os.Stat(libDir); statErr == nil {
			args = append(args, "--symlink", strings.TrimPrefix(libDir, "/"), strings.TrimPrefix(libDir, "/usr"))
		}
	}
	args = append(args,
		"--symlink", "usr/bin", "/bin",
		"--proc", "/proc",
		"--dev", "/dev",
		"--tmpfs", "/tmp",
		"--bind", project, "/workspace",
		"--chdir", sandboxWorkdir,
		"--clearenv",
		"--setenv", "PATH", "/usr/bin:/bin",
		"--setenv", "HOME", "/workspace",
		"--setenv", "TMPDIR", "/tmp",
		"--setenv", "SHELL", sandboxShell,
		"--", sandboxShell, "-lc", command,
	)
	cmd := exec.CommandContext(ctx, bwrap, args...)
	cmd.Env = []string{"PATH=/usr/bin:/bin"}
	return cmd, nil
}
