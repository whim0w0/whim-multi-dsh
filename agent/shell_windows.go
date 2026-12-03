package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	securityCapabilitiesAttribute       = 0x00020009
	allAppPackagesPolicyAttribute       = 0x0002000f
	processCreationAllAppPackagesOptOut = uint32(1)
	tokenIsAppContainer                 = 29
	tokenCapabilities                   = 30
	tokenAppContainerSID                = 31
	disableMaxPrivilege                 = 0x1
	writeRestricted                     = 0x8
	resourceManagerAuthority            = 9
)

// The named capability SIDs are stable. Use their SID strings because
// DeriveCapabilitySidsFromName is unavailable on Windows 10 1703.
const (
	registryReadCapabilitySID        = "S-1-15-3-1024-1065365936-1281604716-3511738428-1654721687-432734479-3232135806-4053264122-3456934681"
	lpacInstrumentationCapabilitySID = "S-1-15-3-1024-3153509613-960666767-3724611135-2725662640-12138253-543910227-1950414635-4190290187"
)

var (
	userenv                   = windows.NewLazySystemDLL("userenv.dll")
	createAppContainerProfile = userenv.NewProc("CreateAppContainerProfile")
	deleteAppContainerProfile = userenv.NewProc("DeleteAppContainerProfile")
	advapi                    = windows.NewLazySystemDLL("advapi32.dll")
	createRestrictedToken     = advapi.NewProc("CreateRestrictedToken")
	accessCheck               = advapi.NewProc("AccessCheck")
)

type appContainerCapabilities struct {
	SID          *windows.SID
	Capabilities *windows.SIDAndAttributes
	Count        uint32
	Reserved     uint32
}

type tokenDefaultDACL struct {
	ACL *windows.ACL
}

type windowsShellSandbox struct {
	base         windows.Token
	packageSID   *windows.SID
	writeSID     *windows.SID
	capabilities []windows.SIDAndAttributes
}

func executePlatformShell(ctx context.Context, project, cwd, command, shell string, isSandbox bool, stdout, stderr io.Writer) (code *int, err error) {
	if isSandbox {
		version := windows.RtlGetVersion()
		if version.MajorVersion < 10 || version.BuildNumber < 15063 {
			return nil, fmt.Errorf("Windows AppContainer shell requires Windows 10 version 1703 or later")
		}
	}
	exe, line, env, err := windowsShellCommand(project, command, shell)
	if err != nil {
		return nil, err
	}
	if !isSandbox {
		return runWindowsShell(ctx, nil, exe, line, cwd, nil, stdout, stderr)
	}

	writeSID, err := newShellWriteSID()
	if err != nil {
		return nil, err
	}
	defer windows.FreeSid(writeSID)

	base, err := restrictShellToken(writeSID)
	if err != nil {
		return nil, err
	}
	defer base.Close()

	capabilities, err := windowsShellCapabilities()
	if err != nil {
		return nil, err
	}
	// Register a unique per-command profile before creating the child. The
	// separate write SID limits writes to resources explicitly granted to it.
	profile, packageSID, err := createShellAppContainerProfile(capabilities)
	if err != nil {
		return nil, err
	}
	defer windows.FreeSid(packageSID)
	defer func() {
		if cleanupErr := deleteShellAppContainerProfile(profile); cleanupErr != nil {
			code = nil
			err = errors.Join(err, cleanupErr)
		}
	}()
	if err := configureShellTokenDefaultDACL(base, packageSID, writeSID); err != nil {
		return nil, err
	}

	workspace, err := prepareWindowsWorkspace(ctx, project, cwd, [2]*windows.SID{packageSID, writeSID})
	if err != nil {
		return nil, err
	}
	defer func() {
		if restoreErr := workspace.restore(true); restoreErr != nil {
			code = nil
			err = errors.Join(err, restoreErr)
		}
	}()

	sandbox := &windowsShellSandbox{base: base, packageSID: packageSID, writeSID: writeSID, capabilities: capabilities}
	code, err = runWindowsShell(ctx, sandbox, exe, line, cwd, env, stdout, stderr)
	if err != nil || code == nil || uint32(*code) != uint32(windows.STATUS_ACCESS_DENIED) || ctx.Err() != nil {
		return code, err
	}
	return code, sandbox.diagnoseAccessDenied(ctx, project, cwd, shell)
}

func (sandbox *windowsShellSandbox) diagnoseAccessDenied(ctx context.Context, project, cwd, shell string) error {
	// Run a fixed command under the same restrictions to separate shell startup
	// from the requested operation. The requested command is never replayed.
	const ready = "WHIM_SHELL_READY"
	probe := func(shell, command string) error {
		executable, line, env, err := windowsShellCommand(project, command, shell)
		if err != nil {
			return err
		}
		probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		output := &limitedBuffer{limit: 1024}
		code, err := runWindowsShell(probeCtx, sandbox, executable, line, cwd, env, output, io.Discard)
		if err != nil {
			return err
		}
		if code == nil {
			return fmt.Errorf("probe returned no exit code")
		}
		if *code != 0 {
			return fmt.Errorf("probe exited with 0x%08X", uint32(*code))
		}
		if strings.TrimSpace(output.b.String()) != ready {
			return fmt.Errorf("probe returned no startup marker")
		}
		return nil
	}

	const status = "Windows shell exited with STATUS_ACCESS_DENIED (0xC0000022)"
	const cmdProbe = "echo " + ready
	if shell == "cmd" {
		if err := probe("cmd", cmdProbe); err != nil {
			return fmt.Errorf("%s. CMD could not run a command that writes no files: %w", status, err)
		}
		return fmt.Errorf("%s. CMD started successfully in a separate probe that writes no files", status)
	}
	powerShellErr := probe("powershell", "Write-Output '"+ready+"'")
	if powerShellErr == nil {
		return fmt.Errorf("%s. PowerShell started successfully in a separate probe that writes no files", status)
	}
	if cmdErr := probe("cmd", cmdProbe); cmdErr != nil {
		return fmt.Errorf("%s. Neither shell could run a command that writes no files. PowerShell: %v. CMD: %v", status, powerShellErr, cmdErr)
	}
	return fmt.Errorf("%s. CMD started in the same AppContainer, while the PowerShell probe failed: %w", status, powerShellErr)
}

func windowsShellCapabilities() ([]windows.SIDAndAttributes, error) {
	// The native runtime reads registry settings and may register ETW providers.
	// The shell has no COM or network capabilities.
	capabilities := make([]windows.SIDAndAttributes, 0, 2)
	for _, value := range []string{registryReadCapabilitySID, lpacInstrumentationCapabilitySID} {
		sid, err := windows.StringToSid(value)
		if err != nil {
			return nil, fmt.Errorf("parse shell AppContainer capability %q: %w", value, err)
		}
		capabilities = append(capabilities, windows.SIDAndAttributes{Sid: sid, Attributes: windows.SE_GROUP_ENABLED})
	}
	return capabilities, nil
}

func createShellAppContainerProfile(capabilities []windows.SIDAndAttributes) (*uint16, *windows.SID, error) {
	name := windows.StringToUTF16Ptr("whim-shell-" + strings.ToLower(rand.Text()))
	label := windows.StringToUTF16Ptr("Whim Multi DSH Shell")
	var sid *windows.SID
	hr, _, _ := createAppContainerProfile.Call(uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(label)),
		uintptr(unsafe.Pointer(label)), uintptr(unsafe.Pointer(unsafe.SliceData(capabilities))),
		uintptr(len(capabilities)), uintptr(unsafe.Pointer(&sid)))
	runtime.KeepAlive(capabilities)
	if uint32(hr) != 0 {
		return nil, nil, fmt.Errorf("create shell AppContainer profile: HRESULT 0x%08x", uint32(hr))
	}
	if sid == nil {
		return nil, nil, errors.Join(errors.New("shell AppContainer profile did not return a package SID"), deleteShellAppContainerProfile(name))
	}
	return name, sid, nil
}

func deleteShellAppContainerProfile(name *uint16) error {
	hr, _, _ := deleteAppContainerProfile.Call(uintptr(unsafe.Pointer(name)))
	if uint32(hr) != 0 {
		return fmt.Errorf("delete shell AppContainer profile: HRESULT 0x%08x", uint32(hr))
	}
	return nil
}

func newShellWriteSID() (*windows.SID, error) {
	// CreateRestrictedToken can reject AppContainer package SIDs in SidsToRestrict.
	// Use a fresh resource-manager SID for the separate write access check.
	var random [16]byte
	rand.Read(random[:])
	authority := windows.SidIdentifierAuthority{Value: [6]byte{0, 0, 0, 0, 0, resourceManagerAuthority}}
	var sid *windows.SID
	err := windows.AllocateAndInitializeSid(&authority, 4,
		binary.LittleEndian.Uint32(random[0:4]), binary.LittleEndian.Uint32(random[4:8]),
		binary.LittleEndian.Uint32(random[8:12]), binary.LittleEndian.Uint32(random[12:16]),
		0, 0, 0, 0, &sid)
	if err != nil {
		return nil, fmt.Errorf("allocate shell write-restriction SID: %w", err)
	}
	return sid, nil
}

func windowsShellCommand(project, command, shell string) (exe, line string, environment []uint16, err error) {
	if strings.ContainsRune(command, 0) {
		return "", "", nil, fmt.Errorf("Windows shell command contains a NUL character")
	}
	system, err := windows.GetSystemDirectory()
	if err != nil {
		return "", "", nil, fmt.Errorf("locate Windows system directory: %w", err)
	}
	winDir, err := windows.GetWindowsDirectory()
	if err != nil {
		return "", "", nil, fmt.Errorf("locate Windows directory: %w", err)
	}
	powershellDir := filepath.Join(system, "WindowsPowerShell", "v1.0")
	cmd := filepath.Join(system, "cmd.exe")
	switch shell {
	case "", "powershell":
		exe = filepath.Join(powershellDir, "powershell.exe")
		line = windows.EscapeArg(exe) + " -NoLogo -NoProfile -NonInteractive -EncodedCommand " + encodePowerShell(command)
	case "cmd":
		exe = cmd
		// cmd parses the text following /s /c itself, removing this outer pair of quotes.
		line = windows.EscapeArg(exe) + " /d /s /c \"" + command + "\""
	default:
		return "", "", nil, fmt.Errorf("unknown Windows shell %q", shell)
	}
	info, err := os.Stat(exe)
	if err != nil {
		return "", "", nil, fmt.Errorf("check Windows shell executable: %w", err)
	}
	if !info.Mode().IsRegular() {
		return "", "", nil, fmt.Errorf("Windows shell executable %q is not a regular file", exe)
	}
	// Keep credentials, user profile paths and PATH entries from the host out of the shell.
	env := []string{
		"APPDATA=" + project, "ComSpec=" + cmd, "HOME=" + project, "LOCALAPPDATA=" + project,
		"PATH=" + system + ";" + winDir + ";" + powershellDir,
		"PATHEXT=.COM;.EXE;.BAT;.CMD", "SystemRoot=" + winDir,
		"TEMP=" + project, "TMP=" + project, "USERPROFILE=" + project, "WINDIR=" + winDir,
	}
	return exe, line, utf16.Encode([]rune(strings.Join(env, "\x00") + "\x00\x00")), nil
}

func encodePowerShell(command string) string {
	encoded := utf16.Encode([]rune(command))
	bytes := make([]byte, len(encoded)*2)
	for i, unit := range encoded {
		binary.LittleEndian.PutUint16(bytes[2*i:], unit)
	}
	return base64.StdEncoding.EncodeToString(bytes)
}

func restrictShellToken(sid *windows.SID) (windows.Token, error) {
	var current windows.Token
	const rights = windows.TOKEN_DUPLICATE | windows.TOKEN_QUERY | windows.TOKEN_ASSIGN_PRIMARY | windows.TOKEN_ADJUST_DEFAULT
	process, err := windows.GetCurrentProcess()
	if err != nil {
		return 0, err
	}
	if err := windows.OpenProcessToken(process, rights, &current); err != nil {
		return 0, fmt.Errorf("open current token for restricted shell: %w", err)
	}
	defer current.Close()
	restrictTo := windows.SIDAndAttributes{Sid: sid}
	var token windows.Token
	ok, _, callErr := createRestrictedToken.Call(uintptr(current), disableMaxPrivilege|writeRestricted, 0, 0, 0, 0, 1,
		uintptr(unsafe.Pointer(&restrictTo)), uintptr(unsafe.Pointer(&token)))
	if ok == 0 {
		return 0, fmt.Errorf("create write-restricted shell token: %w", callErr)
	}
	return token, nil
}

func configureShellTokenDefaultDACL(token windows.Token, packageSID, writeSID *windows.SID) error {
	info, err := readTokenInformation(token, windows.TokenDefaultDacl)
	if err != nil {
		return err
	}
	current := (*tokenDefaultDACL)(unsafe.Pointer(&info[0]))
	user, err := token.GetTokenUser()
	if err != nil {
		return fmt.Errorf("read shell token user: %w", err)
	}

	// New objects that use this default ACL must pass the user, AppContainer,
	// and write-restriction checks. The per-command SIDs grant no access on
	// existing objects unless their ACL explicitly allows them.
	var grants [3]windows.EXPLICIT_ACCESS
	for i, sid := range []*windows.SID{user.User.Sid, packageSID, writeSID} {
		grants[i] = windows.EXPLICIT_ACCESS{
			AccessPermissions: windows.GENERIC_ALL,
			AccessMode:        windows.GRANT_ACCESS,
			Trustee: windows.TRUSTEE{
				TrusteeForm:  windows.TRUSTEE_IS_SID,
				TrusteeValue: windows.TrusteeValueFromSID(sid),
			},
		}
	}
	acl, err := windows.ACLFromEntries(grants[:], current.ACL)
	runtime.KeepAlive(info)
	runtime.KeepAlive(user)
	runtime.KeepAlive(packageSID)
	runtime.KeepAlive(writeSID)
	if err != nil {
		return fmt.Errorf("build shell token default ACL: %w", err)
	}
	updated := tokenDefaultDACL{ACL: acl}
	if err := windows.SetTokenInformation(token, windows.TokenDefaultDacl, (*byte)(unsafe.Pointer(&updated)), uint32(unsafe.Sizeof(updated))); err != nil {
		return fmt.Errorf("set shell token default ACL: %w", err)
	}
	return nil
}

func runWindowsShell(ctx context.Context, sandbox *windowsShellSandbox, executable, line, cwd string, env []uint16, stdout, stderr io.Writer) (*int, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, fmt.Errorf("create shell job: %w", err)
	}
	defer windows.CloseHandle(job)
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		return nil, fmt.Errorf("configure shell job: %w", err)
	}

	input, err := os.Open(os.DevNull)
	if err != nil {
		return nil, err
	}
	defer input.Close()
	outReader, outWriter, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer outReader.Close()
	defer outWriter.Close()
	errReader, errWriter, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer errReader.Close()
	defer errWriter.Close()

	process, err := startWindowsShell(sandbox, executable, line, cwd, env, []*os.File{input, outWriter, errWriter})
	if err != nil {
		return nil, err
	}
	defer windows.CloseHandle(process.Process)
	defer windows.CloseHandle(process.Thread)
	// The child remains suspended until its job and effective token are verified.
	defer windows.TerminateProcess(process.Process, 1)
	if err := windows.AssignProcessToJobObject(job, process.Process); err != nil {
		return nil, fmt.Errorf("assign Windows process to the shell job: %w", err)
	}
	if sandbox != nil {
		if err := sandbox.verifyToken(process.Process); err != nil {
			return nil, err
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	outWriter.Close()
	errWriter.Close()
	if _, err := windows.ResumeThread(process.Thread); err != nil {
		return nil, fmt.Errorf("resume Windows shell: %w", err)
	}

	copied := make(chan error, 2)
	go func() { _, err := io.Copy(stdout, outReader); copied <- err }()
	go func() { _, err := io.Copy(stderr, errReader); copied <- err }()
	code, runErr := waitWindowsShell(ctx, process.Process)
	// Stop any descendants with inherited pipe handles, then drain the output.
	if err := windows.TerminateJobObject(job, 1); err != nil {
		_ = outReader.Close()
		_ = errReader.Close()
		runErr = errors.Join(runErr, fmt.Errorf("stop shell job: %w", err))
	}
	outputErr := errors.Join(<-copied, <-copied)
	if outputErr != nil {
		return code, errors.Join(runErr, outputErr)
	}
	return code, runErr
}

func startWindowsShell(sandbox *windowsShellSandbox, executable, line, cwd string, environment []uint16, stdio []*os.File) (windows.ProcessInformation, error) {
	var process windows.ProcessInformation
	image, err := windows.UTF16PtrFromString(executable)
	if err != nil {
		return process, err
	}
	args, err := windows.UTF16FromString(line)
	if err != nil {
		return process, err
	}
	if len(args) > 32767 {
		return process, fmt.Errorf("Windows shell command exceeds the process command line limit")
	}
	dir, err := windows.UTF16PtrFromString(cwd)
	if err != nil {
		return process, err
	}
	current, err := windows.GetCurrentProcess()
	if err != nil {
		return process, err
	}
	handles := make([]windows.Handle, len(stdio))
	for i, file := range stdio {
		if err := windows.DuplicateHandle(current, windows.Handle(file.Fd()), current, &handles[i], 0, true, windows.DUPLICATE_SAME_ACCESS); err != nil {
			return process, fmt.Errorf("duplicate shell standard I/O handle: %w", err)
		}
		defer windows.CloseHandle(handles[i])
	}
	attributeCount := uint32(1)
	if sandbox != nil {
		attributeCount = 3
	}
	list, err := windows.NewProcThreadAttributeList(attributeCount)
	if err != nil {
		return process, err
	}
	defer list.Delete()
	var capabilities appContainerCapabilities
	policy := processCreationAllAppPackagesOptOut
	if sandbox != nil {
		capabilities = appContainerCapabilities{
			SID:          sandbox.packageSID,
			Capabilities: unsafe.SliceData(sandbox.capabilities),
			Count:        uint32(len(sandbox.capabilities)),
		}
		if err := list.Update(securityCapabilitiesAttribute, unsafe.Pointer(&capabilities), unsafe.Sizeof(capabilities)); err != nil {
			return process, fmt.Errorf("apply AppContainer attributes: %w", err)
		}
		if err := list.Update(allAppPackagesPolicyAttribute, unsafe.Pointer(&policy), unsafe.Sizeof(policy)); err != nil {
			return process, fmt.Errorf("apply less-privileged AppContainer policy: %w", err)
		}
	}
	if err := list.Update(windows.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, unsafe.Pointer(&handles[0]), uintptr(len(handles))*unsafe.Sizeof(handles[0])); err != nil {
		return process, fmt.Errorf("limit inherited shell handles: %w", err)
	}

	info := windows.StartupInfoEx{ProcThreadAttributeList: list.List()}
	info.Cb = uint32(unsafe.Sizeof(info))
	info.Flags = windows.STARTF_USESTDHANDLES
	info.StdInput, info.StdOutput, info.StdErr = handles[0], handles[1], handles[2]
	flags := uint32(windows.EXTENDED_STARTUPINFO_PRESENT | windows.CREATE_UNICODE_ENVIRONMENT | windows.CREATE_SUSPENDED)
	if sandbox == nil {
		err = windows.CreateProcess(image, &args[0], nil, nil, true, flags|windows.CREATE_NO_WINDOW, nil, dir, &info.StartupInfo, &process)
		if err != nil {
			return process, fmt.Errorf("start Windows shell %q in %q: %w", executable, cwd, err)
		}
		return process, nil
	}
	// Use only the redirected handles. A detached shell neither inherits the
	// agent's console nor requests a new console under the restricted token.
	err = windows.CreateProcessAsUser(sandbox.base, image, &args[0], nil, nil, true, flags|windows.DETACHED_PROCESS, unsafe.SliceData(environment), dir, &info.StartupInfo, &process)
	runtime.KeepAlive(capabilities)
	runtime.KeepAlive(sandbox)
	runtime.KeepAlive(policy)
	runtime.KeepAlive(handles)
	if err != nil {
		var errno windows.Errno
		if errors.As(err, &errno) {
			return process, fmt.Errorf("start Windows AppContainer shell %q in %q (CreateProcessAsUserW, Win32 %d): %w", executable, cwd, errno, err)
		}
		return process, fmt.Errorf("start Windows AppContainer shell %q in %q (CreateProcessAsUserW): %w", executable, cwd, err)
	}
	return process, nil
}

func (sandbox *windowsShellSandbox) verifyToken(process windows.Handle) error {
	var token windows.Token
	if err := windows.OpenProcessToken(process, windows.TOKEN_QUERY|windows.TOKEN_DUPLICATE, &token); err != nil {
		return fmt.Errorf("inspect shell process token: %w", err)
	}
	defer token.Close()
	var isAppContainer, size uint32
	if err := windows.GetTokenInformation(token, tokenIsAppContainer, (*byte)(unsafe.Pointer(&isAppContainer)), 4, &size); err != nil {
		return fmt.Errorf("verify AppContainer token: %w", err)
	}
	if isAppContainer == 0 {
		return fmt.Errorf("shell token is not an AppContainer token")
	}
	packageInfo, err := readTokenInformation(token, tokenAppContainerSID)
	if err != nil {
		return err
	}
	actualPackageSID := *(**windows.SID)(unsafe.Pointer(&packageInfo[0]))
	if actualPackageSID == nil || !actualPackageSID.Equals(sandbox.packageSID) {
		return fmt.Errorf("shell process received a different AppContainer identity")
	}
	if err := verifyShellCapabilities(token, sandbox.capabilities); err != nil {
		return err
	}
	if err := verifyWriteRestriction(token, sandbox.writeSID); err != nil {
		return err
	}
	return verifyAppContainerOptOut(token, sandbox.packageSID)
}

func verifyShellCapabilities(token windows.Token, expected []windows.SIDAndAttributes) error {
	info, err := readTokenInformation(token, tokenCapabilities)
	if err != nil {
		return err
	}
	if len(info) < 4 || binary.LittleEndian.Uint32(info) != uint32(len(expected)) {
		return fmt.Errorf("shell process received unexpected AppContainer capabilities")
	}
	actual := (*windows.Tokengroups)(unsafe.Pointer(&info[0])).AllGroups()
	for _, wanted := range expected {
		found := slices.ContainsFunc(actual, func(capability windows.SIDAndAttributes) bool {
			return capability.Sid != nil && capability.Sid.Equals(wanted.Sid) &&
				capability.Attributes&(windows.SE_GROUP_ENABLED|windows.SE_GROUP_USE_FOR_DENY_ONLY) == windows.SE_GROUP_ENABLED
		})
		if !found {
			return fmt.Errorf("shell process is missing AppContainer capability %s", wanted.Sid)
		}
	}
	return nil
}

func verifyAppContainerOptOut(token windows.Token, packageSID *windows.SID) error {
	// Windows 10 1703 can create an LPAC but rejects the Win32 query for token
	// class 46. Check the effective access of the token before resuming it.
	var probeToken windows.Token
	if err := windows.DuplicateTokenEx(token, windows.TOKEN_QUERY, nil, windows.SecurityIdentification, windows.TokenImpersonation, &probeToken); err != nil {
		return fmt.Errorf("duplicate shell token for AppContainer access check: %w", err)
	}
	defer probeToken.Close()

	// Everyone grants the user/group check in both descriptors. The package
	// check must grant the container SID but disregard ALL APPLICATION PACKAGES.
	control, err := checkAppContainerReadAccess(probeToken, packageSID.String())
	if err != nil {
		return fmt.Errorf("verify shell AppContainer package access: %w", err)
	}
	if !control {
		return fmt.Errorf("shell AppContainer access check could not validate the expected package SID")
	}
	allPackages, err := checkAppContainerReadAccess(probeToken, "S-1-15-2-1")
	if err != nil {
		return fmt.Errorf("verify shell AppContainer opt-out: %w", err)
	}
	if allPackages {
		return fmt.Errorf("shell AppContainer still has ALL APPLICATION PACKAGES access")
	}
	return nil
}

func checkAppContainerReadAccess(token windows.Token, sid string) (bool, error) {
	// AccessCheck evaluates this in-memory descriptor without changing any ACL.
	descriptor, err := windows.SecurityDescriptorFromString("O:SYG:SYD:(A;;0x1;;;WD)(A;;0x1;;;" + sid + ")")
	if err != nil {
		return false, err
	}
	const readAccess = 0x1
	mapping := [4]uint32{readAccess, 0x2, 0x4, 0x7} // Generic read, write, execute, all.
	var privileges struct {
		Count   uint32
		Control uint32
		Entry   windows.LUIDAndAttributes
	}
	privilegeSize := uint32(unsafe.Sizeof(privileges))
	var granted, allowed uint32
	ok, _, callErr := accessCheck.Call(uintptr(unsafe.Pointer(descriptor)), uintptr(token), readAccess,
		uintptr(unsafe.Pointer(&mapping)), uintptr(unsafe.Pointer(&privileges)), uintptr(unsafe.Pointer(&privilegeSize)),
		uintptr(unsafe.Pointer(&granted)), uintptr(unsafe.Pointer(&allowed)))
	if ok == 0 {
		return false, callErr
	}
	return allowed != 0, nil
}

func verifyWriteRestriction(token windows.Token, writeSID *windows.SID) error {
	groups, err := readTokenInformation(token, windows.TokenRestrictedSids)
	if err != nil {
		return err
	}
	restrictions := (*windows.Tokengroups)(unsafe.Pointer(&groups[0])).AllGroups()
	if len(restrictions) != 1 || !restrictions[0].Sid.Equals(writeSID) {
		return fmt.Errorf("shell token did not retain the unique project write restriction")
	}
	return nil
}

func readTokenInformation(token windows.Token, class uint32) ([]byte, error) {
	var size uint32
	err := windows.GetTokenInformation(token, class, nil, 0, &size)
	if !errors.Is(err, windows.ERROR_INSUFFICIENT_BUFFER) || size == 0 {
		return nil, fmt.Errorf("size of shell token information %d: %v", class, err)
	}
	buffer := make([]byte, size)
	if err := windows.GetTokenInformation(token, class, &buffer[0], uint32(len(buffer)), &size); err != nil {
		return nil, fmt.Errorf("query shell token information %d: %w", class, err)
	}
	return buffer, nil
}

func waitWindowsShell(ctx context.Context, process windows.Handle) (*int, error) {
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		state, err := windows.WaitForSingleObject(process, 100)
		if err != nil {
			return nil, fmt.Errorf("wait for AppContainer shell: %w", err)
		}
		if state == uint32(windows.WAIT_TIMEOUT) {
			continue
		}
		if state != windows.WAIT_OBJECT_0 {
			return nil, fmt.Errorf("unexpected wait result for AppContainer shell: %d", state)
		}
		var status uint32
		if err := windows.GetExitCodeProcess(process, &status); err != nil {
			return nil, fmt.Errorf("read AppContainer shell exit code: %w", err)
		}
		code := int(status)
		return &code, nil
	}
}
