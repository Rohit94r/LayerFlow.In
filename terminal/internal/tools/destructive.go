package tools

import (
	"path"
	"strings"
)

// destructiveCommand reports why a run_command line is destructive
// (irreversible or high-impact), or "" when it is not. Such commands plan as
// RiskDestructive, so no config "allow" policy or session grant approves
// them (see Approver).
//
// A heuristic over the words of each pipeline segment: it errs towards
// asking (a quoted "rm -rf" inside an echo is flagged too) and cannot see
// through scripts, aliases or variables.
func destructiveCommand(command string) string {
	for _, seg := range shellSegments(command) {
		for i, w := range seg {
			rest := seg[i+1:]
			switch path.Base(w) {
			case "rm":
				if hasShortFlag(rest, 'r', 'R', 'f') || hasWord(rest, "--recursive", "--force") {
					return "deletes files recursively or by force"
				}
			case "git":
				if r := destructiveGit(rest); r != "" {
					return r
				}
			case "find":
				if hasWord(rest, "-delete") || (hasWord(rest, "-exec", "-execdir") && hasWord(rest, "rm")) {
					return "deletes the files find matches"
				}
			case "dd", "shred", "wipefs", "mkfs", "fdisk", "diskutil":
				return "writes to disks or erases data (" + path.Base(w) + ")"
			case "sudo", "doas":
				return "runs with elevated privileges"
			case "chmod", "chown":
				if hasShortFlag(rest, 'R') || hasWord(rest, "--recursive") {
					return "changes permissions recursively"
				}
			}
			if strings.HasPrefix(path.Base(w), "mkfs.") {
				return "formats a filesystem"
			}
		}
	}
	lower := strings.ToLower(command)
	for _, sql := range []string{"drop database", "drop table", "drop schema", "truncate table"} {
		if strings.Contains(lower, sql) {
			return "drops or empties database objects (" + sql + ")"
		}
	}
	return ""
}

// destructiveGit checks the arguments after "git".
func destructiveGit(args []string) string {
	sub := ""
	for i := 0; i < len(args); i++ {
		a := args[i]
		if strings.HasPrefix(a, "-") {
			if a == "-C" || a == "-c" { // global option with a value
				i++
			}
			continue
		}
		sub, args = a, args[i+1:]
		break
	}
	switch sub {
	case "push":
		if hasShortFlag(args, 'f') || hasWord(args, "--force", "--force-with-lease", "--delete", "--mirror", "--prune") {
			return "rewrites or deletes remote history (git push --force/--delete)"
		}
		for _, a := range args {
			if strings.HasPrefix(a, "+") || strings.HasPrefix(a, ":") {
				return "rewrites or deletes remote history (forced refspec)"
			}
		}
	case "reset":
		if hasWord(args, "--hard", "--merge", "--keep") {
			return "discards uncommitted changes (git reset --hard)"
		}
	case "clean":
		if hasShortFlag(args, 'f') || hasWord(args, "--force") {
			return "deletes untracked files (git clean -f)"
		}
	case "checkout":
		if hasWord(args, "--", ".", "-f", "--force") {
			return "discards uncommitted changes (git checkout)"
		}
	case "restore":
		if !hasWord(args, "--staged", "-S") || hasWord(args, "--worktree", "-W") {
			return "discards uncommitted changes (git restore)"
		}
	case "branch":
		if hasWord(args, "-D") || (hasWord(args, "-d", "--delete") && hasWord(args, "-f", "--force")) {
			return "force-deletes a branch (git branch -D)"
		}
	case "stash":
		if hasWord(args, "drop", "clear") {
			return "deletes stashed changes (git stash drop/clear)"
		}
	case "filter-branch", "filter-repo":
		return "rewrites repository history"
	case "update-ref":
		if hasWord(args, "-d") {
			return "deletes a ref (git update-ref -d)"
		}
	case "reflog":
		if hasWord(args, "expire", "delete") {
			return "expires reflog entries"
		}
	case "gc":
		if hasWord(args, "--prune=now", "--prune=all") {
			return "prunes unreachable objects now"
		}
	}
	return ""
}

// shellSegments splits a command line at ; & | and newlines and returns the
// words of each segment with surrounding quotes and parentheses removed.
func shellSegments(command string) [][]string {
	r := strings.NewReplacer(";", "\n", "&", "\n", "|", "\n", "(", " ", ")", " ", "`", " ", "$", " ")
	var out [][]string
	for _, line := range strings.Split(r.Replace(command), "\n") {
		var words []string
		for _, w := range strings.Fields(line) {
			if w = strings.Trim(w, `"'`); w != "" {
				words = append(words, w)
			}
		}
		if len(words) > 0 {
			out = append(out, words)
		}
	}
	return out
}

// hasShortFlag reports whether any single-dash flag word (-rf, -R, -f)
// contains one of the letters.
func hasShortFlag(words []string, letters ...byte) bool {
	for _, w := range words {
		if len(w) < 2 || w[0] != '-' || w[1] == '-' {
			continue
		}
		for _, l := range letters {
			if strings.IndexByte(w[1:], l) >= 0 {
				return true
			}
		}
	}
	return false
}

func hasWord(words []string, want ...string) bool {
	for _, w := range words {
		for _, x := range want {
			if w == x {
				return true
			}
		}
	}
	return false
}
