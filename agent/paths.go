package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func within(root, path string) bool {
	rel, err := filepath.Rel(root, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func validProject(project string) bool {
	return project != "" && project != "." && project != ".." && !strings.ContainsAny(project, `/\\:`)
}

func projectDirectory(root, project string, create bool) (string, error) {
	if project == "" || project == "." || project == ".." || strings.ContainsAny(project, `/\\:`) {
		return "", fmt.Errorf("project must be a single DSH project folder name")
	}
	dir := filepath.Join(root, project)
	if create {
		if err := os.Mkdir(dir, 0755); err != nil && !os.IsExist(err) {
			return "", err
		}
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return "", err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return "", fmt.Errorf("project path must be a real directory under agent data root")
	}
	realDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return "", err
	}
	if !within(root, realDir) {
		return "", fmt.Errorf("project folder escapes configured agent root")
	}
	return realDir, nil
}

func safeRelativeFile(name string) (string, error) {
	if name == "" || strings.Contains(name, `\`) || strings.HasPrefix(name, "/") || strings.Contains(name, ":") {
		return "", fmt.Errorf("invalid relative sync path")
	}
	for _, part := range strings.Split(name, "/") {
		if part == "" || part == "." || part == ".." {
			return "", fmt.Errorf("invalid relative sync path")
		}
	}
	return filepath.FromSlash(name), nil
}

func safeSyncTarget(projectDir, relative string, createParents bool) (string, error) {
	parts := strings.Split(relative, string(filepath.Separator))
	current := projectDir
	for _, part := range parts[:len(parts)-1] {
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if os.IsNotExist(err) && createParents {
			if err = os.Mkdir(current, 0755); err == nil {
				continue
			}
			info, err = os.Lstat(current)
		}
		if err != nil {
			return "", err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return "", fmt.Errorf("sync path contains a symlink or non-directory component")
		}
	}
	target := filepath.Join(current, parts[len(parts)-1])
	info, err := os.Lstat(target)
	if err == nil && (info.Mode()&os.ModeSymlink != 0 || info.IsDir()) {
		return "", fmt.Errorf("sync target is a symlink or directory")
	}
	if err != nil && !os.IsNotExist(err) {
		return "", err
	}
	if !within(projectDir, target) {
		return "", fmt.Errorf("sync path escapes selected project folder")
	}
	return target, nil
}

func fsPath(root string, project, requested string, allowFinalSymlink bool) (string, string, string, error) {
	return fsPathWithCreate(root, project, requested, allowFinalSymlink, true)
}

// Path resolution and read-only probes do not create a project.
// An explicit write or sync still creates the project when required.
func fsPathExisting(root string, project, requested string, allowFinalSymlink bool) (string, string, string, error) {
	return fsPathWithCreate(root, project, requested, allowFinalSymlink, false)
}

func fsPathWithCreate(root string, project, requested string, allowFinalSymlink, create bool) (string, string, string, error) {
	if project == "" {
		if !filepath.IsAbs(requested) {
			return "", "", "", fmt.Errorf("remote path must be absolute")
		}
		rel, err := filepath.Rel(root, filepath.Clean(requested))
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
			return "", "", "", fmt.Errorf("remote path is outside the configured agent data root")
		}
		parts := strings.Split(rel, string(filepath.Separator))
		if len(parts) == 0 || !validProject(parts[0]) {
			return "", "", "", fmt.Errorf("remote path must be inside data/<project>")
		}
		project = parts[0]
		if len(parts) > 1 {
			requested = filepath.ToSlash(filepath.Join(parts[1:]...))
		} else {
			requested = ""
		}
	}
	projectDir, err := projectDirectory(root, project, create)
	if !create && os.IsNotExist(err) && validProject(project) {
		// Resolve a missing project lexically. The first write will create and
		// revalidate the directory; a mere lookup must not create it.
		projectDir = filepath.Join(root, project)
	} else if err != nil {
		return "", "", "", err
	}
	if requested == "." {
		requested = ""
	}
	var target string
	if requested == "" {
		target = projectDir
	} else {
		relative, relErr := safeRelativeFile(filepath.ToSlash(requested))
		if relErr != nil {
			return "", "", "", relErr
		}
		target = filepath.Join(projectDir, relative)
		if !within(projectDir, target) {
			return "", "", "", fmt.Errorf("path escapes selected project folder")
		}
		parts := strings.Split(relative, string(filepath.Separator))
		current := projectDir
		for i, part := range parts {
			current = filepath.Join(current, part)
			info, statErr := os.Lstat(current)
			if os.IsNotExist(statErr) {
				break
			}
			if statErr != nil {
				return "", "", "", statErr
			}
			last := i == len(parts)-1
			if info.Mode()&os.ModeSymlink != 0 {
				if last && allowFinalSymlink {
					break
				}
				return "", "", "", fmt.Errorf("remote filesystem does not follow symbolic links")
			}
			if !last && !info.IsDir() {
				return "", "", "", fmt.Errorf("parent path is not a directory")
			}
		}
	}
	return project, projectDir, target, nil
}
