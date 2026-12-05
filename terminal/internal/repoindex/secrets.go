package repoindex

import (
	"path"
	"regexp"
	"strings"
)

// IsSecretFile reports whether a file name marks a file that must never be
// indexed (environment files, keys, certificates, credential stores).
func IsSecretFile(name string) bool {
	base := strings.ToLower(path.Base(strings.ReplaceAll(name, `\`, "/")))
	switch {
	case base == ".env" || strings.HasPrefix(base, ".env.") || strings.HasSuffix(base, ".env"):
		// .env.example style templates are still excluded: they are
		// frequently copied with real values filled in.
		return true
	case strings.HasSuffix(base, ".pem"), strings.HasSuffix(base, ".key"),
		strings.HasSuffix(base, ".p12"), strings.HasSuffix(base, ".pfx"),
		strings.HasSuffix(base, ".jks"), strings.HasSuffix(base, ".keystore"):
		return true
	case strings.HasPrefix(base, "id_rsa"), strings.HasPrefix(base, "id_dsa"),
		strings.HasPrefix(base, "id_ecdsa"), strings.HasPrefix(base, "id_ed25519"):
		return true
	case strings.HasPrefix(base, "credentials"):
		return true
	case base == ".npmrc", base == ".pypirc", base == ".netrc", base == ".htpasswd":
		return true
	case strings.HasPrefix(base, "secrets."), base == "secrets":
		return true
	}
	return false
}

const redacted = "[REDACTED]"

var (
	// Private key blocks, including an unterminated block (rest of file).
	privateKeyBlock = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|\z)`)

	tokenPatterns = []*regexp.Regexp{
		regexp.MustCompile(`\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[0-9A-Z]{16}\b`),
		regexp.MustCompile(`\bgh[pousr]_[A-Za-z0-9]{36,}\b`),
		regexp.MustCompile(`\bgithub_pat_[A-Za-z0-9_]{22,}\b`),
		regexp.MustCompile(`\bsk-[A-Za-z0-9_-]{20,}`),
		regexp.MustCompile(`\bxox[abprs]-[A-Za-z0-9-]{10,}`),
		regexp.MustCompile(`\blf_live_[A-Za-z0-9]{16,}`),
		regexp.MustCompile(`\bAIza[0-9A-Za-z_-]{35}\b`),
	}

	// password=..., "secret": "...", token: ... with a long literal value.
	assignment = regexp.MustCompile(`(?i)(\b[A-Za-z0-9_.-]*(?:password|passwd|secret|token)[A-Za-z0-9_.-]*["']?\s*(?:=|:)\s*["']?)([^\s"',;()<>{}\[\]]{12,})`)
)

// Redact replaces high-confidence credentials in content with [REDACTED] and
// reports whether anything was replaced. The number of lines is preserved so
// chunk line ranges still match the original file.
func Redact(content string) (string, bool) {
	out := content
	changed := false
	out = privateKeyBlock.ReplaceAllStringFunc(out, func(m string) string {
		changed = true
		return redacted + strings.Repeat("\n", strings.Count(m, "\n"))
	})
	for _, re := range tokenPatterns {
		out = re.ReplaceAllStringFunc(out, func(string) string {
			changed = true
			return redacted
		})
	}
	out = assignment.ReplaceAllStringFunc(out, func(m string) string {
		sub := assignment.FindStringSubmatch(m)
		if sub == nil || strings.Contains(sub[2], redacted) {
			return m
		}
		changed = true
		return sub[1] + redacted
	})
	return out, changed
}
