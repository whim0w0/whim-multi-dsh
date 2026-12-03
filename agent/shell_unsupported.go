//go:build !linux && !windows

package main

import (
	"context"
	"fmt"
	"io"
)

func executePlatformShell(_ context.Context, _, _, _, _ string, _ bool, _, _ io.Writer) (*int, error) {
	return nil, fmt.Errorf("shell execution is unavailable on this platform")
}
