package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

func executePlatformShell(ctx context.Context, project, cwd, command, _ string, isSandbox bool, stdout, stderr io.Writer) (*int, error) {
	var cmd *exec.Cmd
	if isSandbox {
		var err error
		cmd, err = sandboxedShellCommand(ctx, project, cwd, command)
		if err != nil {
			return nil, err
		}
	} else {
		cmd = exec.CommandContext(ctx, env("SHELL", "/bin/bash"), "-lc", command)
		cmd.Dir = cwd
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		cmd.Cancel = func() error {
			err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			if errors.Is(err, syscall.ESRCH) {
				return os.ErrProcessDone
			}
			return err
		}
		cmd.WaitDelay = time.Second
	}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	err := cmd.Run()
	if err == nil {
		code := 0
		return &code, nil
	}
	var exitError *exec.ExitError
	if errors.As(err, &exitError) {
		code := exitError.ExitCode()
		return &code, nil
	}
	return nil, err
}

// sandboxedShellCommand runs a command with the selected project mounted as the
// only writable host directory. Linux requires bubblewrap; unsupported systems
// fail closed instead of silently running an unrestricted shell.
func sandboxedShellCommand(ctx context.Context, project, cwd, command string) (*exec.Cmd, error) {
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
