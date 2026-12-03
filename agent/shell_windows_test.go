package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestWindowsCreatesWriteRestrictedToken(t *testing.T) {
	writeSID, err := newShellWriteSID()
	if err != nil {
		t.Fatal(err)
	}
	defer windows.FreeSid(writeSID)

	token, err := restrictShellToken(writeSID)
	if err != nil {
		t.Fatal(err)
	}
	defer token.Close()
	if err := verifyWriteRestriction(token, writeSID); err != nil {
		t.Fatal(err)
	}
	capabilities, err := windowsShellCapabilities()
	if err != nil {
		t.Fatal(err)
	}
	profile, packageSID, err := createShellAppContainerProfile(capabilities)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.FreeSid(packageSID)
	defer func() {
		if err := deleteShellAppContainerProfile(profile); err != nil {
			t.Error(err)
		}
	}()
	if err := configureShellTokenDefaultDACL(token, packageSID, writeSID); err != nil {
		t.Fatal(err)
	}
	info, err := readTokenInformation(token, windows.TokenDefaultDacl)
	if err != nil {
		t.Fatal(err)
	}
	acl := (*tokenDefaultDACL)(unsafe.Pointer(&info[0])).ACL
	if acl == nil {
		t.Fatal("expected a token default ACL")
	}
	var packageGranted, writeGranted bool
	for i := uint32(0); i < uint32(acl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(acl, i, &ace); err != nil {
			t.Fatal(err)
		}
		if ace.Header.AceType == windows.ACCESS_ALLOWED_ACE_TYPE && ace.Mask&windows.GENERIC_ALL != 0 {
			sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
			packageGranted = packageGranted || sid.Equals(packageSID)
			writeGranted = writeGranted || sid.Equals(writeSID)
		}
	}
	runtime.KeepAlive(info)
	if !packageGranted || !writeGranted {
		t.Fatalf("token default ACL grants: package=%t write restriction=%t", packageGranted, writeGranted)
	}
}

func TestPowerShellWritesOnlySelectedProject(t *testing.T) {
	root := t.TempDir()
	outside := filepath.Join(root, "adjacent.txt")
	literal := "'" + strings.ReplaceAll(outside, "'", "''") + "'"
	command := `Set-Content -LiteralPath 'inside.txt' -Value 'inside' -ErrorAction Stop
try {
  Set-Content -LiteralPath ` + literal + ` -Value 'outside' -ErrorAction Stop
  exit 42
} catch {
  if ($_.CategoryInfo.Category -ne 'PermissionDenied') { throw }
  Write-Output 'outside denied'
}
exit 0`
	out := run(message{Project: "project", Command: command}, root, 4096, "powershell", true)
	if out.ExitCode == nil || *out.ExitCode != 0 {
		t.Fatalf("unexpected Windows shell result: %+v", *out)
	}
	if !strings.Contains(out.Stdout, "outside denied") {
		t.Fatalf("outside write did not report access denied: %+v", *out)
	}
	content, err := os.ReadFile(filepath.Join(root, "project", "inside.txt"))
	if err != nil || strings.TrimSpace(string(content)) != "inside" {
		t.Fatalf("inside file: %q, %v", content, err)
	}
	if _, err := os.Stat(outside); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("outside file must not exist: %v", err)
	}
}

func TestWindowsShellRejectsHardLinkedFile(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "project")
	if err := os.Mkdir(project, 0700); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(root, "outside.txt")
	if err := os.WriteFile(outside, []byte("outside"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(outside, filepath.Join(project, "link.txt")); err != nil {
		t.Fatal(err)
	}
	out := run(message{Project: "project", Command: "exit 0"}, root, 4096, "cmd", true)
	if out.ExitCode != nil || !strings.Contains(out.Stderr, errWorkspaceLink.Error()) {
		t.Fatalf("expected project hard-link rejection: %+v", *out)
	}
}

func TestWindowsCMDShell(t *testing.T) {
	root := t.TempDir()
	out := run(message{Project: "project", Command: "echo cmd works"}, root, 4096, "cmd", true)
	if out.ExitCode == nil || *out.ExitCode != 0 || strings.TrimSpace(out.Stdout) != "cmd works" {
		t.Fatalf("unexpected CMD result: %+v", *out)
	}

	out = run(message{Project: "project", Command: `echo inside>".\inside.txt"`}, root, 4096, "cmd", true)
	if out.ExitCode == nil || *out.ExitCode != 0 {
		t.Fatalf("CMD could not write inside the project: %+v", *out)
	}
	content, err := os.ReadFile(filepath.Join(root, "project", "inside.txt"))
	if err != nil || strings.TrimSpace(string(content)) != "inside" {
		t.Fatalf("inside file: %q, %v", content, err)
	}

	out = run(message{Project: "project", Command: `echo outside>"..\outside.txt"`}, root, 4096, "cmd", true)
	if out.ExitCode == nil || *out.ExitCode == 0 {
		t.Fatalf("expected CMD to report a denied outside write: %+v", *out)
	}
	if _, err := os.Stat(filepath.Join(root, "outside.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("outside file must not exist: %v", err)
	}
}

func TestWindowsPowerShellWithoutSandbox(t *testing.T) {
	root := t.TempDir()
	command := `Set-Content -LiteralPath '..\outside.txt' -Value 'outside' -ErrorAction Stop
Write-Output 'ready'`
	out := run(message{Project: "project", Command: command}, root, 4096, "powershell", false)
	if out.ExitCode == nil || *out.ExitCode != 0 || strings.TrimSpace(out.Stdout) != "ready" {
		t.Fatalf("unexpected unsandboxed PowerShell result: %+v", *out)
	}
	content, err := os.ReadFile(filepath.Join(root, "outside.txt"))
	if err != nil || strings.TrimSpace(string(content)) != "outside" {
		t.Fatalf("outside file: %q, %v", content, err)
	}
}

func TestWindowsShellStartup(t *testing.T) {
	version := windows.RtlGetVersion()
	t.Logf("Windows %d.%d build %d", version.MajorVersion, version.MinorVersion, version.BuildNumber)
	const ready = "WHIM_SHELL_READY"
	for _, mode := range []struct {
		name      string
		isSandbox bool
	}{
		{name: "host"},
		{name: "sandbox", isSandbox: true},
	} {
		t.Run(mode.name, func(t *testing.T) {
			root := t.TempDir()
			for _, probe := range []struct {
				shell   string
				command string
			}{
				{shell: "cmd", command: "echo " + ready},
				{shell: "powershell", command: "Write-Output '" + ready + "'"},
			} {
				t.Run(probe.shell, func(t *testing.T) {
					out := run(message{Project: "startup-probe", Command: probe.command, TimeoutMS: 15000}, root, 4096, probe.shell, mode.isSandbox)
					status := "no exit code"
					if out.ExitCode != nil {
						status = fmt.Sprintf("0x%08X", uint32(*out.ExitCode))
					}
					t.Logf("cwd=%q exit=%s stdout=%q stderr=%q", out.Cwd, status, out.Stdout, out.Stderr)
					if out.ExitCode == nil || *out.ExitCode != 0 || strings.TrimSpace(out.Stdout) != ready {
						t.Fail()
					}
				})
			}
		})
	}
}
