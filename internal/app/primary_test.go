package app

import (
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/Gerry3010/wate/internal/ctl"
)

func TestTheRunningWateKeepsItsPrimaryRecord(t *testing.T) {
	dir := t.TempDir()
	ours := filepath.Join(dir, "wate-"+strconv.Itoa(os.Getpid())+".sock")
	record := ctl.PrimaryFile(dir)
	read := func() string {
		b, _ := os.ReadFile(record)
		return string(b)
	}

	if !ensurePrimary(dir, ours) || read() != ours+"\n" {
		t.Fatalf("a missing record was not written back: %q", read())
	}
	if ensurePrimary(dir, ours) {
		t.Fatal("a record naming us was written again")
	}

	// A wate that is gone: its record makes way.
	if err := os.WriteFile(record, []byte(filepath.Join(dir, "wate-999999999.sock")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if !ensurePrimary(dir, ours) || read() != ours+"\n" {
		t.Fatalf("a dead wate's record was kept: %q", read())
	}

	// Another wate that still runs keeps it.
	other := filepath.Join(dir, "wate-"+strconv.Itoa(os.Getppid())+".sock")
	if err := os.WriteFile(other, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(record, []byte(other+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if ensurePrimary(dir, ours) || read() != other+"\n" {
		t.Fatalf("a live wate's record was taken over: %q", read())
	}
}
