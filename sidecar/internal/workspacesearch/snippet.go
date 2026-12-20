package workspacesearch

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

const snippetLength = 240

// Keep the display text intact. Normalized offsets cannot be applied to the
// source because folding can change the number of code points (e.g. ß -> ss).
func makeSnippet(title, body, query string) string {
	if strings.Contains(Normalize(title), query) {
		return title
	}
	// A literal hit can skip the whole prefix, including in multi-MB documents.
	start := strings.Index(body, query)
	if start >= 0 {
		context := min(32, snippetLength-utf8.RuneCountInString(query))
		for start > 0 && context > 0 {
			_, size := utf8.DecodeLastRuneInString(body[:start])
			start -= size
			context--
		}
		if start > 0 && len(body) <= snippetLength*utf8.UTFMax && utf8.RuneCountInString(body) <= snippetLength {
			start = 0
		}
	}
	// Case, compatibility characters and line breaks can hide a literal hit.
	// Check overlapping windows rather than allocating a folded copy of the document.
	term := strings.Join(strings.Fields(query), " ")
	var window [snippetLength]rune
	var first string
	n := 0
	truncated := start > 0
	for _, r := range body[max(start, 0):] {
		if unicode.IsSpace(r) {
			if n == 0 || window[n-1] == ' ' {
				continue
			}
			r = ' '
		}
		if n == len(window) {
			text := strings.TrimSpace(string(window[:]))
			if start >= 0 || strings.Contains(Normalize(text), term) {
				return withEllipses(text, truncated, true)
			}
			if first == "" {
				first = text
			}
			n = copy(window[:], window[len(window)/2:])
			truncated = true
		}
		window[n] = r
		n++
	}
	text := strings.TrimSpace(string(window[:n]))
	if first != "" && !strings.Contains(Normalize(text), term) {
		// FTS may also match token sequences with different punctuation.
		return first + "…"
	}
	return withEllipses(text, truncated, false)
}

func withEllipses(text string, before, after bool) string {
	if before {
		text = "…" + text
	}
	if after {
		text += "…"
	}
	return text
}
