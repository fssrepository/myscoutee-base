// Package testutil reports fixture setup and teardown failures at the caller.
package testutil

import "testing"

func Require(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}

}

func Close(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Error(err)
	}
}
