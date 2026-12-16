package main

import (
	"errors"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

var shell = syscall.NewLazyDLL("shell32.dll")

func ptr(s string) *uint16 {
	p, _ := syscall.UTF16PtrFromString(s)
	return p
}

func localPath(path string) bool {
	// Reject UNC, device paths, alternate streams, and mapped network drives.
	volume := filepath.VolumeName(path)
	if len(volume) != 2 || !filepath.IsLocal(strings.TrimLeft(path[2:], "\\/")) {
		return false
	}
	kind, _, _ := syscall.NewLazyDLL("kernel32.dll").NewProc("GetDriveTypeW").Call(
		uintptr(unsafe.Pointer(ptr(volume + "\\"))))
	return kind == 2 || kind == 3 || kind == 5 || kind == 6
}

func openWindow(address string) error {
	// Resolve Edge from the system Program Files folders. Never look up a browser on PATH.
	for _, id := range []uintptr{0x2a, 0x26} {
		var folder [syscall.MAX_PATH]uint16
		hr, _, _ := shell.NewProc("SHGetFolderPathW").Call(0, id, 0, 0, uintptr(unsafe.Pointer(&folder[0])))
		if hr != 0 {
			continue
		}
		edge := filepath.Join(syscall.UTF16ToString(folder[:]), "Microsoft", "Edge", "Application", "msedge.exe")
		if err := exec.Command(edge, "--app="+address).Start(); err == nil {
			return nil
		}
	}
	// The address is created entirely by Convert. No command interpreter or file path.
	status, _, _ := shell.NewProc("ShellExecuteW").Call(0, uintptr(unsafe.Pointer(ptr("open"))),
		uintptr(unsafe.Pointer(ptr(address))), 0, 0, 1)
	if status <= 32 {
		return errors.New("Could not open Convert. Check that you have a default web browser.")
	}
	return nil
}

func showError(message string) {
	syscall.NewLazyDLL("user32.dll").NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(ptr(message))),
		uintptr(unsafe.Pointer(ptr("JS SPEC Convert"))), 0x10)
}
