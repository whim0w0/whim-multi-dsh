package main

import (
	"crypto/subtle"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"time"

	"github.com/gorilla/websocket"
)

const (
	relayHandshakeTimeout = 8 * time.Second
	relayPingInterval     = 20 * time.Second
	relayReadTimeout      = 60 * time.Second
)

var relayUpgrader = websocket.Upgrader{
	HandshakeTimeout: relayHandshakeTimeout,
	ReadBufferSize:   4096,
	WriteBufferSize:  4096,
	CheckOrigin:      validBrowserOrigin,
}

func validBrowserOrigin(req *http.Request) bool {
	origins := req.Header.Values("Origin")
	if len(origins) != 1 {
		return false
	}
	origin, err := url.Parse(origins[0])
	return err == nil &&
		(origin.Scheme == "http" || origin.Scheme == "https") &&
		origin.Hostname() != "" && origin.User == nil &&
		origin.Path == "" && !origin.ForceQuery && origin.RawQuery == "" && origin.Fragment == ""
}

func (a *agentRuntime) relayHandler(w http.ResponseWriter, req *http.Request) {
	conn, err := relayUpgrader.Upgrade(w, req, nil)
	if err != nil {
		return
	}
	defer conn.Close()

	deadline := time.Now().Add(relayHandshakeTimeout)
	if err := conn.SetReadDeadline(deadline); err != nil {
		return
	}
	if err := conn.SetWriteDeadline(deadline); err != nil {
		return
	}
	conn.SetReadLimit(64 << 10)
	if err := a.authenticateRelay(conn); err != nil {
		_ = conn.WriteJSON(message{Type: "relay-error", Error: err.Error()})
		return
	}
	// Keep one active execution session on this agent until its transport closes.
	if !a.relayMu.TryLock() {
		_ = conn.WriteJSON(message{Type: "relay-error", Error: "agent already has an active browser relay"})
		return
	}
	defer a.relayMu.Unlock()

	if err := conn.WriteJSON(message{Type: "relay-ready", Node: a.cfg.Node}); err != nil {
		return
	}
	if err := conn.SetReadDeadline(time.Time{}); err != nil {
		return
	}
	if err := conn.SetWriteDeadline(time.Time{}); err != nil {
		return
	}
	conn.SetReadLimit(8 << 20)
	conn.SetPongHandler(func(string) error {
		return conn.SetReadDeadline(time.Now().Add(relayReadTimeout))
	})
	done := make(chan struct{})
	defer close(done)
	go pingRelay(conn, done)
	log.Printf("browser relay connected as node %s", a.cfg.Node)
	err = a.serveRelay(conn)
	if websocket.IsCloseError(err, websocket.CloseNormalClosure, websocket.CloseGoingAway) {
		log.Printf("browser relay disconnected for node %s", a.cfg.Node)
	} else if err != nil {
		log.Printf("browser relay ended for node %s: %v", a.cfg.Node, err)
	}
}

func pingRelay(conn *websocket.Conn, done <-chan struct{}) {
	ticker := time.NewTicker(relayPingInterval)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return
		case <-ticker.C:
			if err := conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(relayHandshakeTimeout)); err != nil {
				_ = conn.Close()
				return
			}
		}
	}
}

func (a *agentRuntime) authenticateRelay(conn *websocket.Conn) error {
	var hello struct {
		Type  string `json:"type"`
		Token string `json:"token"`
	}
	if err := conn.ReadJSON(&hello); err != nil || hello.Type != "relay" {
		return fmt.Errorf("expected relay authentication message")
	}
	if subtle.ConstantTimeCompare([]byte(hello.Token), []byte(a.cfg.Token)) != 1 {
		return fmt.Errorf("shared token does not match")
	}
	return nil
}
