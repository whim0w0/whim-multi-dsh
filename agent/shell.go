package main

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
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

func run(m message, root string, limit int, shell string, isSandbox bool) *result {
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
	stdout := &limitedBuffer{limit: limit}
	stderr := &limitedBuffer{limit: limit}
	out.ExitCode, err = executePlatformShell(ctx, project, cwd, m.Command, shell, isSandbox, stdout, stderr)
	out.Stdout = stdout.b.String()
	out.Stderr = stderr.b.String()
	out.Truncated = stdout.truncated || stderr.truncated
	if ctx.Err() == context.DeadlineExceeded {
		out.TimedOut = true
		out.Stderr += "\n[whim-multi-dsh: timed out]"
	}
	if err != nil && err != context.DeadlineExceeded {
		if out.Stderr != "" {
			out.Stderr += "\n"
		}
		out.Stderr += err.Error()
	}
	return out
}
