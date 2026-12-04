package tools

import (
	"context"
	"errors"
	"fmt"
	"os"
)

// FileChange is one approved file write: what the file held before (Existed
// false: it did not exist) and the full content written.
type FileChange struct {
	Path    string // relative to the project root
	Existed bool
	Before  string
	After   string
}

// Checkpointer saves a file's previous state before an approved write, so
// the write can be undone later (internal/checkpoints).
type Checkpointer interface {
	Checkpoint(ctx context.Context, change FileChange) error
}

// errChangedOnDisk means the file no longer matches the content the approved
// diff was computed from.
var errChangedOnDisk = errors.New("changed on disk")

// verifyUnchanged re-reads the target just before a write and checks it still
// matches what the approved diff was computed from. Approval can take a
// while; if the user (or another process) edited the file meanwhile, writing
// the approved content would silently drop their edit.
func verifyUnchanged(plan *Plan) error {
	data, err := os.ReadFile(plan.absPath)
	exists := err == nil
	if err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("re-read %s: %w", plan.Path, err)
	}
	if exists != plan.Existed || (exists && string(data) != plan.Before) {
		return errChangedOnDisk
	}
	return nil
}

func changedOnDiskResult(plan *Plan) CallResult {
	return CallResult{
		Content: fmt.Sprintf("error: %s changed on disk while this change was waiting for approval, so nothing was written "+
			"(the approved diff no longer applies). Read the file again and redo the change from its current content.", plan.Path),
		IsError: true,
		Path:    plan.Path,
	}
}
