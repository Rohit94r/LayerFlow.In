package repoindex

import (
	"regexp"
	"strings"
)

// rule is one compiled gitignore line. base is the slash-separated directory
// (relative to the scan root, "" for the root) of the ignore file it came
// from; the pattern is matched against paths relative to that directory.
type rule struct {
	re      *regexp.Regexp
	neg     bool
	dirOnly bool
	base    string
}

// ruleSet is an ordered list of rules; the last matching rule wins, as in git.
type ruleSet struct {
	rules []rule
}

// add parses the content of an ignore file located in directory base.
func (s *ruleSet) add(base, content string) {
	for _, line := range strings.Split(content, "\n") {
		if r, ok := parseRule(base, line); ok {
			s.rules = append(s.rules, r)
		}
	}
}

// clone returns a copy that can be extended without affecting s.
func (s *ruleSet) clone() *ruleSet {
	return &ruleSet{rules: append([]rule(nil), s.rules...)}
}

// ignored reports whether rel (slash-separated, relative to the scan root)
// is ignored.
func (s *ruleSet) ignored(rel string, isDir bool) bool {
	ignored := false
	for _, r := range s.rules {
		if r.dirOnly && !isDir {
			continue
		}
		sub := rel
		if r.base != "" {
			if !strings.HasPrefix(rel, r.base+"/") {
				continue
			}
			sub = rel[len(r.base)+1:]
		}
		if r.re.MatchString(sub) {
			ignored = !r.neg
		}
	}
	return ignored
}

func parseRule(base, line string) (rule, bool) {
	line = strings.TrimSuffix(line, "\r")
	// Trailing spaces are dropped unless escaped with a backslash.
	for strings.HasSuffix(line, " ") && !strings.HasSuffix(line, "\\ ") {
		line = line[:len(line)-1]
	}
	if line == "" || strings.HasPrefix(line, "#") {
		return rule{}, false
	}
	r := rule{base: base}
	if strings.HasPrefix(line, "!") {
		r.neg = true
		line = line[1:]
	} else if strings.HasPrefix(line, `\!`) || strings.HasPrefix(line, `\#`) {
		line = line[1:]
	}
	if strings.HasSuffix(line, "/") {
		r.dirOnly = true
		line = strings.TrimRight(line, "/")
	}
	if line == "" {
		return rule{}, false
	}
	anchored := strings.Contains(line, "/")
	line = strings.TrimPrefix(line, "/")
	expr := "^"
	if !anchored {
		expr += "(?:.*/)?"
	}
	expr += globToRegexp(line) + "$"
	re, err := regexp.Compile(expr)
	if err != nil {
		return rule{}, false
	}
	r.re = re
	return r, true
}

// globToRegexp translates gitignore glob syntax to a regular expression body.
func globToRegexp(p string) string {
	var b strings.Builder
	for i := 0; i < len(p); i++ {
		c := p[i]
		switch c {
		case '*':
			if i+1 < len(p) && p[i+1] == '*' {
				atStart := i == 0 || p[i-1] == '/'
				j := i + 2
				if atStart && j < len(p) && p[j] == '/' {
					b.WriteString("(?:.*/)?") // "**/"
					i = j
					continue
				}
				if atStart && j == len(p) {
					b.WriteString(".*") // trailing "/**"
					i = j - 1
					continue
				}
				b.WriteString("[^/]*")
				i++
				continue
			}
			b.WriteString("[^/]*")
		case '?':
			b.WriteString("[^/]")
		case '[':
			end := strings.IndexByte(p[i+1:], ']')
			// A ']' right after '[' or '[!' is a literal member; keep it simple.
			if end <= 0 {
				b.WriteString(`\[`)
				continue
			}
			class := p[i+1 : i+1+end]
			if strings.HasPrefix(class, "!") {
				class = "^" + class[1:]
			}
			class = strings.ReplaceAll(class, `\`, `\\`)
			b.WriteString("[" + class + "]")
			i += end + 1
		case '\\':
			if i+1 < len(p) {
				i++
				b.WriteString(regexp.QuoteMeta(string(p[i])))
			}
		default:
			b.WriteString(regexp.QuoteMeta(string(c)))
		}
	}
	return b.String()
}
