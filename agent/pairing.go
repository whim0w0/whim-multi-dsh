package main

import (
	"crypto/subtle"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"github.com/gorilla/websocket"
)

type pairMessage struct {
	Type  string `json:"type"`
	URL   string `json:"url"`
	Token string `json:"token"`
}

func (a *agentRuntime) pairHandler(w http.ResponseWriter, req *http.Request) {
	if req.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	conn, err := (&websocket.Upgrader{
		ReadBufferSize:  4096,
		WriteBufferSize: 4096,
		CheckOrigin:     func(*http.Request) bool { return true },
	}).Upgrade(w, req, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	conn.SetReadLimit(64 << 10)
	var pair pairMessage
	if err := conn.ReadJSON(&pair); err != nil {
		_ = conn.WriteJSON(map[string]string{"type": "pair-error", "error": "invalid pairing request"})
		return
	}
	endpoint, err := validatePair(req, pair, a.cfg.Token)
	if err != nil {
		_ = conn.WriteJSON(map[string]string{"type": "pair-error", "error": err.Error()})
		return
	}
	a.pair(endpoint)
	_ = conn.WriteJSON(map[string]string{"type": "paired", "node": a.cfg.Node})
}

func validatePair(req *http.Request, pair pairMessage, expectedToken string) (string, error) {
	if pair.Type != "pair" {
		return "", fmt.Errorf("expected pair message")
	}
	if len(pair.Token) != len(expectedToken) || subtle.ConstantTimeCompare([]byte(pair.Token), []byte(expectedToken)) != 1 {
		return "", fmt.Errorf("shared token does not match")
	}
	origin, err := url.Parse(req.Header.Get("Origin"))
	if err != nil || (origin.Scheme != "http" && origin.Scheme != "https") || origin.Host == "" || origin.User != nil || origin.Path != "" || origin.RawQuery != "" || origin.Fragment != "" {
		return "", fmt.Errorf("a valid DSH page Origin is required")
	}
	endpoint, err := url.Parse(strings.TrimSpace(pair.URL))
	if err != nil || (endpoint.Scheme != "ws" && endpoint.Scheme != "wss") || endpoint.Host == "" || endpoint.User != nil || endpoint.Fragment != "" {
		return "", fmt.Errorf("broker URL must use ws:// or wss://")
	}
	if !strings.EqualFold(endpoint.Hostname(), origin.Hostname()) || effectivePort(endpoint.Scheme, endpoint.Port()) != effectivePort(origin.Scheme, origin.Port()) {
		return "", fmt.Errorf("broker host and port must match the DSH page origin")
	}
	if origin.Scheme == "https" && endpoint.Scheme != "wss" {
		return "", fmt.Errorf("an HTTPS DSH page requires a secure wss:// broker")
	}
	if endpoint.Path != "/whim-agent" || endpoint.RawQuery != "" {
		return "", fmt.Errorf("broker URL must use the /whim-agent path without a query")
	}
	return endpoint.String(), nil
}

func effectivePort(scheme, port string) string {
	if port != "" {
		return port
	}
	switch scheme {
	case "http", "ws":
		return "80"
	case "https", "wss":
		return "443"
	default:
		return ""
	}
}
