package testutil

import (
	"errors"
	"testing"
)

type reporter struct {
	testing.TB
	fatal, nonfatal any
}

func (r *reporter) Fatal(args ...any) { r.fatal = args[0] }
func (r *reporter) Error(args ...any) { r.nonfatal = args[0] }

func TestFixtureFailures(t *testing.T) {
	r := &reporter{TB: t}
	Require(r, nil)
	Close(r, nil)
	if r.fatal != nil || r.nonfatal != nil {
		t.Fatal("unexpected report")
	}
	setup, cleanup := errors.New("setup"), errors.New("cleanup")
	Require(r, setup)
	Close(r, cleanup)
	if r.fatal != setup || r.nonfatal != cleanup {
		t.Fatal(r.fatal, r.nonfatal)
	}
}
