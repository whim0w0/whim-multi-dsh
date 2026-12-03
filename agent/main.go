package main

import (
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"time"
)

func main() {
	executable := mustExecutable()
	cfg, configPath, err := loadConfig(executable)
	if err != nil {
		log.Fatal(err)
	}
	root := cfg.Root
	if err = os.MkdirAll(root, 0755); err != nil {
		log.Fatalf("create agent data root: %v", err)
	}
	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		log.Fatal(err)
	}
	address := net.JoinHostPort(cfg.ListenHost, strconv.Itoa(cfg.ListenPort))
	service := &agentRuntime{cfg: cfg, root: root, limit: 256000}
	mux := http.NewServeMux()
	mux.HandleFunc("/relay", service.relayHandler)
	mux.HandleFunc("/health", func(w http.ResponseWriter, req *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = w.Write([]byte("ok\n"))
	})
	server := &http.Server{Addr: address, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	scheme := "ws"
	if cfg.TLSCertFile != "" {
		scheme = "wss"
	}
	log.Printf("config=%s node=%s root=%s relay-listener=%s://%s/relay is_sandbox=%t", configPath, cfg.Node, root, scheme, address, cfg.IsSandbox)
	if cfg.TLSCertFile != "" {
		err = server.ListenAndServeTLS(cfg.TLSCertFile, cfg.TLSKeyFile)
	} else {
		err = server.ListenAndServe()
	}
	if err != nil && err != http.ErrServerClosed {
		log.Fatalf("start browser relay listener: %v", err)
	}
}

func mustExecutable() string {
	p, e := os.Executable()
	if e != nil {
		panic(fmt.Sprint("executable path: ", e))
	}
	p, e = filepath.EvalSymlinks(p)
	if e != nil {
		panic(fmt.Sprint("resolve executable path: ", e))
	}
	return p
}
