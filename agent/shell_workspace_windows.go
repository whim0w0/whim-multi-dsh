package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

type windowsFileID struct {
	volume, indexHigh, indexLow uint32
}

type workspacePermissions struct {
	project  string
	sids     [2]*windows.SID
	original map[windowsFileID]*windows.SECURITY_DESCRIPTOR
}

const workspaceSecurity = windows.DACL_SECURITY_INFORMATION | windows.LABEL_SECURITY_INFORMATION

var deleteWorkspaceACE = windows.NewLazySystemDLL("advapi32.dll").NewProc("DeleteAce")

func prepareWindowsWorkspace(ctx context.Context, project, cwd string, sids [2]*windows.SID) (*workspacePermissions, error) {
	relativeCwd, err := filepath.Rel(project, cwd)
	if err != nil || !filepath.IsAbs(project) || !filepath.IsLocal(relativeCwd) {
		return nil, fmt.Errorf("AppContainer requires a working directory inside the local project")
	}
	drive := filepath.VolumeName(project)
	if len(drive) != 2 || drive[1] != ':' {
		return nil, fmt.Errorf("AppContainer shell requires a local NTFS project drive")
	}
	driveRoot, err := windows.UTF16PtrFromString(drive + `\`)
	if err != nil {
		return nil, err
	}
	if windows.GetDriveType(driveRoot) != windows.DRIVE_FIXED {
		return nil, fmt.Errorf("AppContainer shell requires a fixed local NTFS project drive")
	}
	root, _, err := openWorkspaceObject(project, project)
	if err != nil {
		return nil, err
	}
	var fileSystem [32]uint16
	err = windows.GetVolumeInformationByHandle(root, nil, 0, nil, nil, nil, &fileSystem[0], uint32(len(fileSystem)))
	windows.CloseHandle(root)
	if err != nil {
		return nil, fmt.Errorf("check the project volume: %w", err)
	}
	if !strings.EqualFold(windows.UTF16ToString(fileSystem[:]), "NTFS") {
		return nil, fmt.Errorf("AppContainer shell requires an NTFS project directory")
	}
	if err := filepath.WalkDir(project, func(path string, _ fs.DirEntry, visitErr error) error {
		if visitErr != nil {
			return visitErr
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		handle, _, err := openWorkspaceObject(project, path)
		if err != nil {
			return err
		}
		return windows.CloseHandle(handle)
	}); err != nil {
		return nil, err
	}

	folderLabel, err := windows.SecurityDescriptorFromString("S:(ML;OICI;NW;;;LW)")
	if err != nil {
		return nil, err
	}
	fileLabel, err := windows.SecurityDescriptorFromString("S:(ML;;NW;;;LW)")
	if err != nil {
		return nil, err
	}
	permissions := &workspacePermissions{project: project, sids: sids, original: make(map[windowsFileID]*windows.SECURITY_DESCRIPTOR)}
	err = filepath.WalkDir(project, func(path string, entry fs.DirEntry, visitErr error) error {
		if visitErr != nil {
			return visitErr
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		handle, id, err := openWorkspaceObject(project, path)
		if err != nil {
			return err
		}
		defer windows.CloseHandle(handle)

		original, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, workspaceSecurity)
		if err != nil {
			return fmt.Errorf("read project ACL for %q: %w", path, err)
		}
		dacl, _, err := original.DACL()
		if err != nil || dacl == nil {
			return fmt.Errorf("project entry %q must have a Windows DACL", path)
		}

		label := fileLabel
		var inheritance uint32
		if entry.IsDir() {
			label = folderLabel
			inheritance = windows.OBJECT_INHERIT_ACE | windows.CONTAINER_INHERIT_ACE
		}
		sacl, _, err := label.SACL()
		if err != nil {
			return err
		}
		grants := make([]windows.EXPLICIT_ACCESS, 0, len(sids))
		for _, sid := range sids {
			grants = append(grants, windows.EXPLICIT_ACCESS{
				AccessPermissions: windows.FILE_GENERIC_READ | windows.FILE_GENERIC_WRITE | windows.FILE_GENERIC_EXECUTE | windows.DELETE,
				AccessMode:        windows.GRANT_ACCESS,
				Inheritance:       inheritance,
				Trustee: windows.TRUSTEE{
					TrusteeForm:  windows.TRUSTEE_IS_SID,
					TrusteeValue: windows.TrusteeValueFromSID(sid),
				},
			})
		}
		granted, err := windows.ACLFromEntries(grants, dacl)
		if err != nil {
			return fmt.Errorf("build AppContainer ACL for %q: %w", path, err)
		}
		permissions.original[id] = original
		if err := windows.SetSecurityInfo(handle, windows.SE_FILE_OBJECT, workspaceSecurity, nil, nil, granted, sacl); err != nil {
			return fmt.Errorf("grant project access to AppContainer for %q: %w", path, err)
		}
		return nil
	})
	if err != nil {
		return nil, errors.Join(err, permissions.restore(false))
	}
	return permissions, nil
}

var errWorkspaceLink = errors.New("shell project contains a reparse point or hard link")

func openWorkspaceObject(project, path string) (windows.Handle, windowsFileID, error) {
	fail := func(err error) (windows.Handle, windowsFileID, error) {
		return windows.InvalidHandle, windowsFileID{}, fmt.Errorf("inspect AppContainer project entry %q: %w", path, err)
	}
	name, err := windows.UTF16PtrFromString(`\\?\` + path)
	if err != nil {
		return fail(err)
	}
	// MAXIMUM_ALLOWED prevents SetSecurityInfo from recursively updating ACLs.
	// Open each object by handle and verify it before changing any permissions.
	handle, err := windows.CreateFile(name, windows.MAXIMUM_ALLOWED, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE,
		nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return fail(err)
	}
	var info windows.ByHandleFileInformation
	err = windows.GetFileInformationByHandle(handle, &info)
	if err != nil {
		windows.CloseHandle(handle)
		return fail(err)
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 ||
		(info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 && info.NumberOfLinks != 1) {
		windows.CloseHandle(handle)
		return fail(errWorkspaceLink)
	}
	var final [32768]uint16
	n, err := windows.GetFinalPathNameByHandle(handle, &final[0], uint32(len(final)), 0)
	if err != nil || n >= uint32(len(final)) {
		windows.CloseHandle(handle)
		return fail(fmt.Errorf("get canonical file name: %v", err))
	}
	resolved := strings.TrimPrefix(windows.UTF16ToString(final[:n]), `\\?\`)
	if !strings.EqualFold(path, resolved) || !within(project, resolved) {
		windows.CloseHandle(handle)
		return fail(fmt.Errorf("resolved object is outside its expected project path"))
	}
	return handle, windowsFileID{info.VolumeSerialNumber, info.FileIndexHigh, info.FileIndexLow}, nil
}

func (p *workspacePermissions) restore(removeNewGrants bool) error {
	if len(p.original) == 0 {
		return nil
	}
	var cleanupErr error
	walkErr := filepath.WalkDir(p.project, func(path string, entry fs.DirEntry, visitErr error) error {
		if visitErr != nil {
			cleanupErr = errors.Join(cleanupErr, visitErr)
			return nil
		}
		handle, id, err := openWorkspaceObject(p.project, path)
		if err != nil {
			if !errors.Is(err, errWorkspaceLink) && !os.IsNotExist(err) {
				cleanupErr = errors.Join(cleanupErr, err)
			}
			if entry.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		defer windows.CloseHandle(handle)
		if original, existed := p.original[id]; existed {
			err = restoreWorkspaceDescriptor(handle, original)
		} else if removeNewGrants {
			err = removeInheritedWorkspaceGrants(handle, p.sids)
		}
		if err != nil {
			cleanupErr = errors.Join(cleanupErr, fmt.Errorf("restore project ACL for %q: %w", path, err))
		}
		return nil
	})
	if err := errors.Join(cleanupErr, walkErr); err != nil {
		return fmt.Errorf("clean up AppContainer project permissions: %w", err)
	}
	return nil
}

func restoreWorkspaceDescriptor(handle windows.Handle, sd *windows.SECURITY_DESCRIPTOR) error {
	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	sacl, _, err := sd.SACL()
	if err != nil && !errors.Is(err, windows.ERROR_OBJECT_NOT_FOUND) {
		return err
	}
	return windows.SetSecurityInfo(handle, windows.SE_FILE_OBJECT, workspaceSecurity, nil, nil, dacl, sacl)
}

func removeInheritedWorkspaceGrants(handle windows.Handle, sids [2]*windows.SID) error {
	sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return err
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	if dacl == nil {
		return nil
	}
	removed := false
	for i := int(dacl.AceCount) - 1; i >= 0; i-- {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, uint32(i), &ace); err != nil {
			return err
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			continue
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		if !sid.Equals(sids[0]) && !sid.Equals(sids[1]) {
			continue
		}
		ok, _, err := deleteWorkspaceACE.Call(uintptr(unsafe.Pointer(dacl)), uintptr(i))
		if ok == 0 {
			return err
		}
		removed = true
	}
	if !removed {
		return nil
	}
	return windows.SetSecurityInfo(handle, windows.SE_FILE_OBJECT, workspaceSecurity, nil, nil, dacl, nil)
}
