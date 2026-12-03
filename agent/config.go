package main

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v3"
)

type agentConfig struct {
	ListenHost   string `yaml:"listenHost"`
	ListenPort   int    `yaml:"listenPort"`
	Token        string `yaml:"token"`
	Node         string `yaml:"node"`
	Root         string `yaml:"root"`
	TLSCertFile  string `yaml:"tlsCertFile"`
	TLSKeyFile   string `yaml:"tlsKeyFile"`
	WindowsShell string `yaml:"windowsShell"`
	IsSandbox    bool   `yaml:"is_sandbox"`
}

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func loadConfig(executable string) (agentConfig, string, error) {
	configPath := filepath.Join(filepath.Dir(executable), "config.yaml")
	contents, err := os.ReadFile(configPath)
	if err != nil {
		return agentConfig{}, configPath, fmt.Errorf("read agent config %s: %w", configPath, err)
	}
	cfg := agentConfig{IsSandbox: true}
	decoder := yaml.NewDecoder(bytes.NewReader(contents))
	decoder.KnownFields(true)
	if err = decoder.Decode(&cfg); err != nil {
		return agentConfig{}, configPath, fmt.Errorf("parse agent config %s: %w", configPath, err)
	}
	cfg.ListenHost = strings.TrimSpace(cfg.ListenHost)
	cfg.Token = strings.TrimSpace(cfg.Token)
	if cfg.Token == "" {
		return agentConfig{}, configPath, fmt.Errorf("config.yaml must set token")
	}
	if cfg.ListenHost == "" {
		cfg.ListenHost = "127.0.0.1"
	}
	if cfg.ListenPort == 0 {
		cfg.ListenPort = 12345
	}
	if cfg.ListenPort < 1 || cfg.ListenPort > 65535 {
		return agentConfig{}, configPath, fmt.Errorf("listenPort in config.yaml must be between 1 and 65535")
	}
	cfg.TLSCertFile = strings.TrimSpace(cfg.TLSCertFile)
	cfg.TLSKeyFile = strings.TrimSpace(cfg.TLSKeyFile)
	if (cfg.TLSCertFile == "") != (cfg.TLSKeyFile == "") {
		return agentConfig{}, configPath, fmt.Errorf("config.yaml must set both tlsCertFile and tlsKeyFile to enable TLS")
	}
	if cfg.TLSCertFile != "" {
		dir := filepath.Dir(configPath)
		if !filepath.IsAbs(cfg.TLSCertFile) {
			cfg.TLSCertFile = filepath.Join(dir, cfg.TLSCertFile)
		}
		if !filepath.IsAbs(cfg.TLSKeyFile) {
			cfg.TLSKeyFile = filepath.Join(dir, cfg.TLSKeyFile)
		}
	}
	cfg.WindowsShell = strings.ToLower(strings.TrimSpace(cfg.WindowsShell))
	if cfg.WindowsShell != "" && cfg.WindowsShell != "powershell" && cfg.WindowsShell != "cmd" {
		return agentConfig{}, configPath, fmt.Errorf("config.yaml windowsShell must be powershell or cmd")
	}
	cfg.Node = strings.TrimSpace(cfg.Node)
	cfg.Root = strings.TrimSpace(cfg.Root)
	if cfg.Node == "" {
		cfg.Node = strings.ReplaceAll(env("COMPUTERNAME", env("HOSTNAME", "node")), " ", "-")
	}
	if cfg.Root == "" {
		cfg.Root = "data"
	}
	if !filepath.IsAbs(cfg.Root) {
		cfg.Root = filepath.Join(filepath.Dir(configPath), cfg.Root)
	}
	cfg.Root, err = filepath.Abs(cfg.Root)
	if err != nil {
		return agentConfig{}, configPath, fmt.Errorf("resolve root in config.yaml: %w", err)
	}
	return cfg, configPath, nil
}
