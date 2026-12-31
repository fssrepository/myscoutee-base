package service

import (
	"io"
	"os"
	"syscall"
)

// Check both the opened descriptor and the actual bytes read. Files may grow
// between Stat and Read, and a final symlink must never be followed.
func readRegular(path string, limit int64, invalid error) ([]byte, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if size, ok := regularSize(f); !ok || size > limit {
		return nil, invalid
	}
	return readBounded(f, limit, invalid)
}

func regularSize(f *os.File) (int64, bool) {
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() {
		return 0, false
	}
	return st.Size(), true
}

func readBounded(r io.Reader, limit int64, invalid error) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil || int64(len(data)) > limit {
		clear(data)
		return nil, invalid
	}
	return data, nil
}

// Missing or non-regular state entries have service-specific absence semantics.
func readState(path string, limit int64, missing, invalid error) ([]byte, error) {
	st, err := os.Lstat(path)
	if os.IsNotExist(err) || err == nil && !st.Mode().IsRegular() {
		return nil, missing
	}
	if err != nil || st.Size() > limit {
		return nil, invalid
	}
	return readRegular(path, limit, invalid)
}
