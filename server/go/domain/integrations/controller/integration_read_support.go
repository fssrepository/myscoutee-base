package controller

import (
	"errors"
	"net/http"
)

func PageLimit(limit int) error {
	if limit < 1 || limit > 100 {
		return errors.New("limit must be between 1 and 100.")
	}
	return nil
}

func Found[T any](value *T) (*T, int) {
	if value == nil {
		return nil, http.StatusNotFound
	}
	return value, http.StatusOK
}
