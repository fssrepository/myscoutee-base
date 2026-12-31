package service

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/iotest"
)

func TestBoundedReadsDiscardPartialData(t *testing.T) {
	for _, r := range []io.Reader{strings.NewReader("abcd"), io.MultiReader(strings.NewReader("abc"), iotest.ErrReader(io.ErrUnexpectedEOF))} {
		if b, err := readBounded(r, 3, ErrUpdateState); b != nil || err != ErrUpdateState {
			t.Fatal(b, err)
		}
	}
	dir := t.TempDir()
	f, err := os.CreateTemp(dir, "file")
	if err != nil {
		t.Fatal(err)
	}
	if err = f.Close(); err != nil {
		t.Fatal(err)
	}
	if _, ok := regularSize(f); ok {
		t.Fatal("closed file accepted")
	}
	long := filepath.Join(dir, strings.Repeat("x", 300))
	if updateDirectory(long) != ErrUpdateState {
		t.Fatal("unexpected directory error")
	}
	if _, err := updateBytes(long, 100); err != ErrUpdateState {
		t.Fatal(err)
	}
	if _, err := listUpdateEntries(f.Name(), 1); err == nil {
		t.Fatal("file used as directory")
	}
	if err := os.Mkdir(filepath.Join(dir, "other"), 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := listUpdateEntries(dir, 1); err != ErrUpdateState {
		t.Fatal(err)
	}
}
