package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadShellSandboxSetting(t *testing.T) {
	for _, test := range []struct {
		name    string
		setting string
		want    bool
	}{
		{name: "default", want: true},
		{name: "enabled", setting: "is_sandbox: true\n", want: true},
		{name: "disabled", setting: "is_sandbox: false\n", want: false},
	} {
		t.Run(test.name, func(t *testing.T) {
			dir := t.TempDir()
			contents := "token: test-token\n" + test.setting
			if err := os.WriteFile(filepath.Join(dir, "config.yaml"), []byte(contents), 0600); err != nil {
				t.Fatal(err)
			}
			cfg, _, err := loadConfig(filepath.Join(dir, "whim-multi-dsh-agent"))
			if err != nil {
				t.Fatal(err)
			}
			if cfg.IsSandbox != test.want {
				t.Fatalf("is_sandbox = %t, want %t", cfg.IsSandbox, test.want)
			}
		})
	}
}
