package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/config"
	"github.com/layerflow/terminal/internal/link"
	"github.com/layerflow/terminal/internal/repoindex"
)

// indexAPI is the part of the cloud client the index commands use.
type indexAPI interface {
	repoindex.API
	IndexStatus(ctx context.Context, projectID string) (*cloud.IndexStatus, error)
	IndexClear(ctx context.Context, projectID string) error
}

// errIndexDeclined means the user did not consent; nothing was sent.
var errIndexDeclined = errors.New("indexing cancelled: nothing was sent")

type indexParams struct {
	root      string
	projectID string
	api       indexAPI
	consent   *repoindex.Consent
	yes       bool
	dryRun    bool
	maxBytes  int64
	in        io.Reader
	out       io.Writer
}

func newIndexCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "index",
		Short: "Index this project's files for search in LayerFlow",
		Long: `Scan the linked folder locally and upload a redacted, chunked index of its
source files so LayerFlow chat and agents can search your code.

Only authorized files are read: .gitignore and .layerflowignore are respected,
dependency and build folders, binaries, minified and oversized files are
skipped, secret files (.env*, keys, credentials…) are never read, and
credentials inside files are redacted before upload. Only files that are new
or changed (by content hash) are uploaded; files that disappeared are removed.

The first time per project you are shown what will be sent and asked to
confirm (--yes skips the question). --dry-run lists what would be sent and
uploads nothing.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			p, err := newIndexParams(cmd)
			if err != nil {
				return err
			}
			p.yes, _ = cmd.Flags().GetBool("yes")
			p.dryRun, _ = cmd.Flags().GetBool("dry-run")
			if mb, _ := cmd.Flags().GetInt("max-upload-mb"); mb > 0 {
				p.maxBytes = int64(mb) << 20
			}
			ctx, cancel := context.WithTimeout(cmd.Context(), 30*time.Minute)
			defer cancel()
			return runIndex(ctx, p)
		},
	}
	cmd.Flags().Bool("dry-run", false, "List what would be sent; upload nothing")
	cmd.Flags().BoolP("yes", "y", false, "Consent to indexing without asking")
	cmd.Flags().Int("max-upload-mb", 0, "Total upload cap in MB (default: index.max_upload_mb, else 50)")
	cmd.AddCommand(
		&cobra.Command{
			Use:   "status",
			Short: "Show what is indexed for this project",
			Args:  cobra.NoArgs,
			RunE: func(cmd *cobra.Command, args []string) error {
				p, err := newIndexParams(cmd)
				if err != nil {
					return err
				}
				return runIndexStatus(cmd.Context(), p)
			},
		},
		&cobra.Command{
			Use:   "clear",
			Short: "Delete this project's local-source index from LayerFlow",
			Args:  cobra.NoArgs,
			RunE: func(cmd *cobra.Command, args []string) error {
				p, err := newIndexParams(cmd)
				if err != nil {
					return err
				}
				return runIndexClear(cmd.Context(), p)
			},
		},
	)
	return cmd
}

func newIndexParams(cmd *cobra.Command) (indexParams, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return indexParams{}, err
	}
	l, root, err := link.Find(cwd)
	if err != nil {
		return indexParams{}, err
	}
	if l == nil {
		return indexParams{}, errors.New("this folder is not linked to a project: run `lf link` first")
	}
	cfg, err := config.Load(root)
	if err != nil {
		return indexParams{}, fmt.Errorf("load config: %w", err)
	}
	client, err := apiClient()
	if err != nil {
		return indexParams{}, err
	}
	consent, err := repoindex.DefaultConsent()
	if err != nil {
		return indexParams{}, err
	}
	p := indexParams{
		root: root, projectID: l.ProjectID, api: client, consent: consent,
		in: cmd.InOrStdin(), out: cmd.OutOrStdout(),
	}
	if cfg.Index.MaxUploadMB > 0 {
		p.maxBytes = int64(cfg.Index.MaxUploadMB) << 20
	}
	return p, nil
}

// runIndex scans, asks for consent when needed and uploads the delta.
func runIndex(ctx context.Context, p indexParams) error {
	scan, err := repoindex.Scan(ctx, p.root)
	if err != nil {
		return fmt.Errorf("scan %s: %w", p.root, err)
	}
	opts := repoindex.Options{ProjectID: p.projectID, MaxUploadBytes: p.maxBytes}

	if p.dryRun {
		manifest, merr := p.api.IndexManifest(ctx, p.projectID)
		if merr != nil {
			fmt.Fprintf(p.out, "(could not fetch the server manifest: %v — listing every indexable file)\n", merr)
			manifest = nil
		}
		rep := repoindex.Preview(scan, manifest, opts)
		printDryRun(p.out, scan, rep)
		return nil
	}

	if !p.consent.Has(p.projectID) {
		printPreview(p.out, scan)
		if !p.yes {
			ok, err := askYesNo(p.in, p.out, "Upload this index to your LayerFlow project? [y/N] ")
			if err != nil {
				return fmt.Errorf("consent required: re-run `lf index` interactively or with --yes (%w)", err)
			}
			if !ok {
				return errIndexDeclined
			}
		}
		if err := p.consent.Grant(p.projectID, p.root); err != nil {
			return fmt.Errorf("remember consent: %w", err)
		}
	}

	opts.Revision = repoindex.Revision(p.root)
	rep, err := repoindex.Sync(ctx, p.api, scan, opts)
	if rep != nil {
		printReport(p.out, rep)
	}
	return err
}

func askYesNo(in io.Reader, out io.Writer, prompt string) (bool, error) {
	fmt.Fprint(out, prompt)
	line, err := bufio.NewReader(in).ReadString('\n')
	if err != nil && strings.TrimSpace(line) == "" {
		fmt.Fprintln(out)
		return false, err
	}
	a := strings.ToLower(strings.TrimSpace(line))
	return a == "y" || a == "yes", nil
}

func sortedReasons(m map[string]int) []string {
	keys := make([]string, 0, len(m))
	for k, v := range m {
		if v > 0 {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	return keys
}

func humanBytes(n int64) string {
	switch {
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%.1f KB", float64(n)/(1<<10))
	}
	return fmt.Sprintf("%d B", n)
}

// printPreview is the consent screen: what will be sent and what never is.
func printPreview(w io.Writer, scan *repoindex.ScanResult) {
	fmt.Fprintf(w, "LayerFlow will index %d files (%s) from %s.\n", len(scan.Files), humanBytes(scan.TotalBytes()), scan.Root)
	fmt.Fprintln(w, "Each file is split into text chunks; credentials found inside files are redacted before upload.")
	if len(scan.Skipped) > 0 {
		fmt.Fprintln(w, "Excluded (never read or sent):")
		for _, r := range sortedReasons(scan.Skipped) {
			fmt.Fprintf(w, "  %-20s %d\n", r, scan.Skipped[r])
		}
	}
	fmt.Fprintln(w, "See exactly what would be sent with `lf index --dry-run`.")
}

func printDryRun(w io.Writer, scan *repoindex.ScanResult, rep *repoindex.Report) {
	fmt.Fprintf(w, "Dry run: nothing will be uploaded. Root: %s\n", scan.Root)
	for _, f := range rep.ToUpload {
		fmt.Fprintf(w, "  send    %-8s %s\n", humanBytes(f.Size), f.Path)
	}
	for _, d := range rep.Deletes {
		fmt.Fprintf(w, "  delete  %s\n", d)
	}
	for _, r := range sortedReasons(scan.Skipped) {
		fmt.Fprintf(w, "  skipped %-20s %d  e.g. %s\n", r, scan.Skipped[r], strings.Join(scan.Examples[r], ", "))
	}
	if n := rep.Skipped[repoindex.ReasonUploadCap]; n > 0 {
		fmt.Fprintf(w, "  skipped %-20s %d (total upload cap)\n", repoindex.ReasonUploadCap, n)
	}
	printCounts(w, rep, len(rep.ToUpload), len(rep.Deletes))
}

func printReport(w io.Writer, rep *repoindex.Report) {
	printCounts(w, rep, rep.Uploaded, rep.Deleted)
	for _, r := range rep.Rejected {
		fmt.Fprintf(w, "  rejected %s: %s\n", r.Path, r.Reason)
	}
	if rep.Redacted > 0 {
		fmt.Fprintf(w, "  credentials redacted in %d files\n", rep.Redacted)
	}
}

func printCounts(w io.Writer, rep *repoindex.Report, uploaded, deleted int) {
	fmt.Fprintf(w, "scanned %d · uploaded %d · skipped %d · unchanged %d · deleted %d · rejected %d\n",
		rep.Scanned, uploaded, rep.SkippedAll, rep.Unchanged, deleted, len(rep.Rejected))
}

func runIndexStatus(ctx context.Context, p indexParams) error {
	st, err := p.api.IndexStatus(ctx, p.projectID)
	if err != nil {
		return err
	}
	last := "never"
	if st.Local.LastIndexedAt != nil && *st.Local.LastIndexedAt != "" {
		last = *st.Local.LastIndexedAt
	}
	fmt.Fprintf(p.out, "Local files: %d files, %d chunks, last indexed %s", st.Local.Files, st.Local.Chunks, last)
	if st.Local.Revision != nil && *st.Local.Revision != "" {
		rev := *st.Local.Revision
		if len(rev) > 12 {
			rev = rev[:12]
		}
		fmt.Fprintf(p.out, " (revision %s)", rev)
	}
	fmt.Fprintln(p.out)
	fmt.Fprintf(p.out, "GitHub:      %d files, %d chunks\n", st.Github.Files, st.Github.Chunks)
	if st.EmbeddingPending != nil {
		fmt.Fprintf(p.out, "Embeddings pending: %v\n", st.EmbeddingPending)
	}
	fmt.Fprintf(p.out, "Consent:     %s\n", map[bool]string{true: "granted", false: "not granted (the next `lf index` will ask)"}[p.consent.Has(p.projectID)])
	return nil
}

func runIndexClear(ctx context.Context, p indexParams) error {
	if err := p.api.IndexClear(ctx, p.projectID); err != nil {
		return err
	}
	fmt.Fprintln(p.out, "Cleared the local-source index for this project.")
	return nil
}

// autoIndex runs an incremental index at the end of an agent session. It is
// silent unless something was sent, never blocks on input and only runs when
// the user already consented and index.auto is not false.
func (e *agentEnv) autoIndex(ctx context.Context) {
	if !e.metered || e.link == nil || e.client == nil || !e.cfg.AutoIndex() {
		return
	}
	consent, err := repoindex.DefaultConsent()
	if err != nil || !consent.Has(e.link.ProjectID) {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	var buf strings.Builder
	p := indexParams{
		root: e.root, projectID: e.link.ProjectID, api: e.client, consent: consent,
		in: strings.NewReader(""), out: &buf,
	}
	if e.cfg.Index.MaxUploadMB > 0 {
		p.maxBytes = int64(e.cfg.Index.MaxUploadMB) << 20
	}
	if err := runIndex(ctx, p); err != nil {
		slog.Warn("auto index", "err", err)
		return
	}
	fmt.Fprintln(os.Stderr, "  (index) "+strings.TrimSpace(lastLine(buf.String())))
}

func lastLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.LastIndexByte(s, '\n'); i >= 0 {
		return s[i+1:]
	}
	return s
}

// offerIndex asks, right after `lf link`, whether to index the project now.
func offerIndex(ctx context.Context, client indexAPI, cfg *config.Config, dir, projectID string, in io.Reader, out io.Writer) {
	if !cfg.AutoIndex() {
		return
	}
	consent, err := repoindex.DefaultConsent()
	if err != nil {
		return
	}
	if consent.Has(projectID) {
		return
	}
	fmt.Fprintln(out)
	p := indexParams{root: dir, projectID: projectID, api: client, consent: consent, in: in, out: out}
	if cfg.Index.MaxUploadMB > 0 {
		p.maxBytes = int64(cfg.Index.MaxUploadMB) << 20
	}
	if err := runIndex(ctx, p); err != nil {
		if errors.Is(err, errIndexDeclined) {
			fmt.Fprintln(out, "Skipped. Run `lf index --dry-run` to preview, `lf index` to index later.")
			return
		}
		fmt.Fprintf(out, "Indexing failed: %v (retry with `lf index`)\n", err)
	}
}
