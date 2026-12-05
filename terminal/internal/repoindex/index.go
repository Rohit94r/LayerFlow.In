package repoindex

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"

	"github.com/layerflow/terminal/internal/cloud"
)

// Request limits of the server contract (the CLI stays under them).
const (
	MaxBatchFiles  = 200
	MaxBatchBytes  = 1_500_000 // server limit: 2 MB
	MaxDeleteBatch = 500
	Source         = "local"
)

// API is the part of the cloud client the indexer uses.
type API interface {
	IndexManifest(ctx context.Context, projectID string) ([]cloud.IndexManifestEntry, error)
	IndexUpload(ctx context.Context, projectID string, req cloud.IndexUploadRequest) (*cloud.IndexUploadResponse, error)
}

// Options configure Sync.
type Options struct {
	ProjectID      string
	Revision       string
	MaxUploadBytes int64 // total content bytes per run (0: DefaultMaxUploadMB)
	DryRun         bool
}

// Report is the outcome of a run.
type Report struct {
	Scanned    int
	Unchanged  int
	Uploaded   int // accepted by the server
	Deleted    int
	Skipped    map[string]int // locally excluded, by reason
	SkippedAll int            // locally excluded + server-skipped
	Rejected   []cloud.IndexRejection
	Redacted   int // files in which credentials were redacted

	// Plan: what a dry run would send (also filled on a real run).
	ToUpload []File
	Deletes  []string
}

// Plan diffs the scan against the server manifest: files that are new or
// whose hash changed are uploaded, manifest paths missing locally deleted.
func Plan(scan *ScanResult, manifest []cloud.IndexManifestEntry) (upload []File, unchanged int, deletes []string) {
	remote := make(map[string]string, len(manifest))
	for _, m := range manifest {
		remote[m.Path] = m.SHA256
	}
	local := make(map[string]bool, len(scan.Files))
	for _, f := range scan.Files {
		local[f.Path] = true
		if remote[f.Path] == f.SHA256 {
			unchanged++
			continue
		}
		upload = append(upload, f)
	}
	for p := range remote {
		if !local[p] && safeRemotePath(p) {
			deletes = append(deletes, p)
		}
	}
	sort.Strings(deletes)
	return upload, unchanged, deletes
}

// safeRemotePath guards deletePaths built from server data.
func safeRemotePath(p string) bool {
	if p == "" || strings.HasPrefix(p, "/") || strings.Contains(p, `\`) || strings.ContainsRune(p, 0) {
		return false
	}
	for _, part := range strings.Split(p, "/") {
		if part == ".." {
			return false
		}
	}
	return true
}

// Sync fetches the manifest, uploads new and changed files in batches under
// the request limits (splitting on 413) and deletes vanished files. With
// DryRun it only computes the plan; nothing is uploaded.
func Sync(ctx context.Context, api API, scan *ScanResult, opts Options) (*Report, error) {
	manifest, err := api.IndexManifest(ctx, opts.ProjectID)
	if err != nil {
		return nil, err
	}
	return syncWith(ctx, api, scan, manifest, opts)
}

// Preview computes what Sync would send against manifest (nil: the server
// holds nothing) without any network access.
func Preview(scan *ScanResult, manifest []cloud.IndexManifestEntry, opts Options) *Report {
	opts.DryRun = true
	r, _ := syncWith(context.Background(), nil, scan, manifest, opts)
	return r
}

func syncWith(ctx context.Context, api API, scan *ScanResult, manifest []cloud.IndexManifestEntry, opts Options) (*Report, error) {
	upload, unchanged, deletes := Plan(scan, manifest)

	maxBytes := opts.MaxUploadBytes
	if maxBytes <= 0 {
		maxBytes = DefaultMaxUploadMB << 20
	}
	rep := &Report{
		Scanned:   scan.Scanned(),
		Unchanged: unchanged,
		Skipped:   map[string]int{},
		Deletes:   deletes,
	}
	for k, v := range scan.Skipped {
		rep.Skipped[k] = v
		rep.SkippedAll += v
	}
	var total int64
	for _, f := range upload {
		if total+f.Size > maxBytes {
			rep.Skipped[ReasonUploadCap]++
			rep.SkippedAll++
			continue
		}
		total += f.Size
		rep.ToUpload = append(rep.ToUpload, f)
	}
	if opts.DryRun {
		return rep, nil
	}

	u := &uploader{api: api, opts: opts, rep: rep}
	var batch []cloud.IndexFile
	var batchBytes int
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		err := u.sendFiles(ctx, batch)
		batch, batchBytes = nil, 0
		return err
	}
	for _, f := range rep.ToUpload {
		cf, redacted, err := prepare(f)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue // vanished mid-run
			}
			rep.Rejected = append(rep.Rejected, cloud.IndexRejection{Path: f.Path, Reason: "local: " + err.Error()})
			continue
		}
		if redacted {
			rep.Redacted++
		}
		size := estimateSize(cf)
		if len(batch) > 0 && (len(batch) >= MaxBatchFiles || batchBytes+size > MaxBatchBytes) {
			if err := flush(); err != nil {
				return rep, err
			}
		}
		batch = append(batch, cf)
		batchBytes += size
	}
	if err := flush(); err != nil {
		return rep, err
	}
	for i := 0; i < len(deletes); i += MaxDeleteBatch {
		end := min(i+MaxDeleteBatch, len(deletes))
		if err := u.sendDeletes(ctx, deletes[i:end]); err != nil {
			return rep, err
		}
	}
	return rep, nil
}

func estimateSize(f cloud.IndexFile) int {
	data, err := json.Marshal(f)
	if err != nil {
		return MaxBatchBytes
	}
	return len(data)
}

// prepare reads a file again, hashes the original content, redacts
// credentials and chunks the result.
func prepare(f File) (cloud.IndexFile, bool, error) {
	data, err := os.ReadFile(f.Abs)
	if err != nil {
		return cloud.IndexFile{}, false, err
	}
	if len(data) > MaxFileSize {
		return cloud.IndexFile{}, false, errors.New("file grew past the size cap")
	}
	if reason := contentReason(f.Path, data); reason != "" {
		return cloud.IndexFile{}, false, errors.New(reason)
	}
	sum := sha256.Sum256(data)
	text, redacted := Redact(string(data))
	return cloud.IndexFile{
		Path:     f.Path,
		SHA256:   hex.EncodeToString(sum[:]),
		Size:     int64(len(data)),
		Language: f.Language,
		Chunks:   Chunk(text),
	}, redacted, nil
}

type uploader struct {
	api  API
	opts Options
	rep  *Report
}

func (u *uploader) post(ctx context.Context, files []cloud.IndexFile, deletes []string) (*cloud.IndexUploadResponse, error) {
	if files == nil {
		files = []cloud.IndexFile{}
	}
	return u.api.IndexUpload(ctx, u.opts.ProjectID, cloud.IndexUploadRequest{
		Source: Source, Revision: u.opts.Revision, Files: files, DeletePaths: deletes,
	})
}

func (u *uploader) record(resp *cloud.IndexUploadResponse) {
	u.rep.Uploaded += resp.Accepted
	u.rep.Deleted += resp.Deleted
	u.rep.SkippedAll += resp.Skipped
	u.rep.Rejected = append(u.rep.Rejected, resp.Rejected...)
}

// sendFiles uploads a batch, halving it whenever the server answers 413.
func (u *uploader) sendFiles(ctx context.Context, files []cloud.IndexFile) error {
	resp, err := u.post(ctx, files, nil)
	switch {
	case err == nil:
		u.record(resp)
		return nil
	case errors.Is(err, cloud.ErrTooLarge) && len(files) > 1:
		mid := len(files) / 2
		if err := u.sendFiles(ctx, files[:mid]); err != nil {
			return err
		}
		return u.sendFiles(ctx, files[mid:])
	case errors.Is(err, cloud.ErrTooLarge):
		u.rep.Rejected = append(u.rep.Rejected, cloud.IndexRejection{Path: files[0].Path, Reason: "too large for the server"})
		return nil
	default:
		return fmt.Errorf("upload index files: %w", err)
	}
}

func (u *uploader) sendDeletes(ctx context.Context, paths []string) error {
	resp, err := u.post(ctx, nil, paths)
	switch {
	case err == nil:
		u.record(resp)
		return nil
	case errors.Is(err, cloud.ErrTooLarge) && len(paths) > 1:
		mid := len(paths) / 2
		if err := u.sendDeletes(ctx, paths[:mid]); err != nil {
			return err
		}
		return u.sendDeletes(ctx, paths[mid:])
	default:
		return fmt.Errorf("delete index files: %w", err)
	}
}
