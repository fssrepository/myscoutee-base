package service

import (
	"context"
	_ "embed"
	"encoding/json"
	"regexp"
	"strings"
)

// HTML 4 named references, plus the numeric apostrophe used by Spring.
//
//go:embed entities.json
var entities []byte
var escapeHTML = htmlReplacer(entities)

func htmlReplacer(entities []byte) *strings.Replacer {
	var names map[string]string
	if err := json.Unmarshal(entities, &names); err != nil {
		panic(err)
	}
	pairs := make([]string, 0, len(names)*2)
	for char, entity := range names {
		pairs = append(pairs, char, entity)
	}
	return strings.NewReplacer(pairs...)
}

var braced = regexp.MustCompile(`\{\{[\s\v]*([a-zA-Z0-9_.-]+)[\s\v]*\}\}`)
var token = regexp.MustCompile(`@([a-zA-Z][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*)`)

type Renderer struct{}

func (Renderer) RenderText(_ context.Context, template string, variables map[string]string) (string, error) {
	return RenderText(template, variables), nil
}

func RenderSubject(template string, variables map[string]string) string {
	return RenderText(template, variables)
}

func RenderText(template string, variables map[string]string) string {
	return render(template, variables, false)
}

func RenderHTML(template string, variables map[string]string) string {
	return render(template, variables, true)
}

func render(template string, variables map[string]string, html bool) string {
	if strings.TrimSpace(template) == "" {
		return ""
	}
	for _, pattern := range []*regexp.Regexp{braced, token} {
		var out strings.Builder
		start := 0
		for _, match := range pattern.FindAllStringSubmatchIndex(template, -1) {
			if pattern == token && match[0] > 0 && strings.IndexByte("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._%+-", template[match[0]-1]) >= 0 {
				continue
			}
			value, ok := variables[template[match[2]:match[3]]]
			if !ok {
				continue
			}
			out.WriteString(template[start:match[0]])
			if html {
				value = escapeHTML.Replace(value)
			}
			out.WriteString(value)
			start = match[1]
		}
		if start > 0 {
			out.WriteString(template[start:])
			template = out.String()
		}
	}
	return template
}
