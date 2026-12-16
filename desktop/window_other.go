//go:build !windows

package main

import (
	"fmt"
	"os"
)

func localPath(path string) bool      { return true }
func openWindow(address string) error { fmt.Println(address); return nil }
func showError(message string)        { fmt.Fprintln(os.Stderr, message) }
