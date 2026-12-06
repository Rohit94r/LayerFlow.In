package main

import (
	"context"
	"database/sql"
	"fmt"
	"io"
	"log/slog"
	"os"
	"runtime"
	"strings"
	gosync "sync"
	"time"

	"github.com/layerflow/terminal/internal/agent"
	"github.com/layerflow/terminal/internal/audit"
	"github.com/layerflow/terminal/internal/checkpoints"
	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/config"
	"github.com/layerflow/terminal/internal/link"
	"github.com/layerflow/terminal/internal/session"
	"github.com/layerflow/terminal/internal/storage"
	lfsync "github.com/layerflow/terminal/internal/sync"
	"github.com/layerflow/terminal/internal/tools"
	"github.com/layerflow/terminal/internal/ui/backend"
)

// agentEnv is everything one agent session needs. The TUI (`lf`) and the
// headless `lf chat` share it, so both get the same project root, approval
// policy, project context and sync behaviour.
type agentEnv struct {
	cfg   *config.Config
	db    *sql.DB
	store *session.SQLStore
	// client is the model client: the LayerFlow gateway, or a direct
	// provider client when there is no LayerFlow key. nil: no credentials.
	client  *cloud.Client
	metered bool // client is the LayerFlow gateway
	baseURL string
	key     string

	root        string     // project root: the linked folder, else the working directory
	link        *link.Link // nil when the folder is not linked
	projectName string
	contextText string // shared project context for the system prompt
	// instructions come from AGENTS.md / LAYERFLOW.md /
	// .layerflow/instructions.md in the project root.
	instructions string
	model        string
	models       []string // gateway models available to this workspace
	modelChosen  bool     // the model came from --model or the config, not the fallback
	jobID        string
	// contextWindow is the model's context window in tokens (0: default);
	// history above agent.CompactThreshold of it is compacted first.
	contextWindow int
	// testCommand verifies Build-mode changes: test_command from config,
	// else detected from the project's manifests ("" when none).
	testCommand string

	pushMu gosync.Mutex

	auditOnce gosync.Once
	audit     *audit.Log
}

// auditLog is the hash-chained audit log every executed tool call is
// written to (verified by lf doctor --audit). nil when it cannot be opened:
// auditing then degrades to off rather than blocking the session.
func (e *agentEnv) auditLog() agent.Auditor {
	e.auditOnce.Do(func() {
		if e.db == nil {
			return
		}
		l, err := audit.New(e.db)
		if err != nil {
			slog.Warn("open audit log", "err", err)
			return
		}
		e.audit = l
	})
	if e.audit == nil {
		return nil
	}
	return e.audit
}

// openAgentEnv loads config for the project root, opens local storage and,
// when logged in, fetches the model list and the linked project's context.
// Problems that only degrade the session are reported on warn.
func openAgentEnv(ctx context.Context, modelFlag, providerFlag string, warn io.Writer) (*agentEnv, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return nil, err
	}
	l, root, err := link.Find(cwd)
	if err != nil {
		return nil, err
	}
	cfg, err := config.Load(root)
	if err != nil {
		return nil, fmt.Errorf("load config: %w", err)
	}
	db, err := storage.Open(&storage.Options{})
	if err != nil {
		return nil, fmt.Errorf("open storage: %w", err)
	}
	e := &agentEnv{
		cfg:   cfg,
		db:    db,
		store: session.NewSQLStore(db),
		root:  root,
		link:  l,
		model: resolveChatModel(cfg, modelFlag),
		// a --model flag or a configured model is the user's choice; otherwise
		// the operator's default model wins over the built-in fallback.
		// (the config's built-in default, deepseek-chat, is not a choice).
		modelChosen: strings.TrimSpace(modelFlag) != "" ||
			(strings.TrimSpace(cfg.Model) != "" && strings.TrimSpace(cfg.Model) != cloud.DefaultModel),
	}
	if l != nil {
		e.projectName = l.Name
	}
	e.testCommand = agent.ResolveTestCommand(cfg.TestCommand, root)
	e.instructions, _ = agent.LoadInstructions(root)

	if key, keyErr := cloud.ResolveAPIKey(cfg); keyErr == nil {
		e.baseURL, e.key = cloud.ResolveBaseURL(cfg), key
		e.client = cloud.NewClient(e.baseURL, key)
		e.metered = true
		e.loadRemote(ctx, warn)
	} else if dc, provider, err := resolveDirectClient(cfg, providerFlag); err == nil {
		e.client = dc
		fmt.Fprintf(warn, "  (direct mode → %s — not metered by LayerFlow, no project context. Run `lf login` to fix.)\n", provider)
	}
	return e, nil
}

// loadRemote fetches what the session needs from LayerFlow. Failures only
// degrade the session.
func (e *agentEnv) loadRemote(ctx context.Context, warn io.Writer) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	if models, err := e.client.ListModels(ctx); err == nil {
		e.models = nil
		var found bool
		var first, operatorDefault string
		for _, m := range models {
			if !m.Available {
				continue
			}
			e.models = append(e.models, m.ID)
			if first == "" {
				first = m.ID
			}
			if m.Default {
				operatorDefault = m.ID
			}
			found = found || m.ID == e.model
		}
		e.model = pickModel(e.model, e.modelChosen, found, operatorDefault, first, warn)
	}

	e.jobID = attachJob(e.cfg.JobID)
	if e.link != nil {
		offerHint(ctx, e.client, e.link.ProjectID, warn)
	}

	if e.link != nil {
		pc, err := e.client.GetProjectContext(ctx, e.link.ProjectID)
		if err != nil {
			fmt.Fprintf(warn, "  (project context for %s unavailable: %v)\n", e.link.Name, err)
			return
		}
		e.contextText = pc.ContextText
		if pc.Project.Name != "" {
			e.projectName = pc.Project.Name
		}
	}
}

func (e *agentEnv) close() { _ = storage.Close() }

func (e *agentEnv) projectID() string {
	if e.link == nil {
		return ""
	}
	return e.link.ProjectID
}

func (e *agentEnv) systemPrompt() string {
	return agent.SystemPrompt(agent.Env{
		Root:         e.root,
		OS:           runtime.GOOS,
		Shell:        tools.ShellName(),
		ProjectName:  e.projectName,
		ContextText:  e.contextText,
		Instructions: e.instructions,
	})
}

// compactor summarizes sessions with the agent's model client.
func (e *agentEnv) compactor() *agent.Compactor {
	return &agent.Compactor{Client: e.client, Model: e.model, ProjectID: e.projectID(), JobID: e.jobID}
}

// recorder journals sessions and messages for sync. Only gateway sessions
// sync; direct mode has no LayerFlow account to sync to.
func (e *agentEnv) recorder() *lfsync.Recorder {
	if !e.metered {
		return nil
	}
	return &lfsync.Recorder{DB: e.db, ProjectID: e.projectID()}
}

// push sends the journal to LayerFlow. Concurrent calls collapse into one.
func (e *agentEnv) push(ctx context.Context) {
	if !e.metered || !e.pushMu.TryLock() {
		return
	}
	defer e.pushMu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if _, err := lfsync.PushPending(ctx, e.db, lfsync.NewHTTPClientWithKey(e.baseURL, e.key)); err != nil {
		slog.Warn("sync push", "err", err)
	}
	flushTaskOutbox(ctx, e)
}

// backendState prepares the TUI backend.
func (e *agentEnv) backendState() *backend.State {
	return &backend.State{
		Client:        e.client,
		Sessions:      e.store,
		Project:       e.root,
		Model:         e.model,
		Models:        e.models,
		ProjectID:     e.projectID(),
		ProjectName:   e.projectName,
		SystemPrompt:  e.systemPrompt(),
		JobID:         e.jobID,
		Policy:        tools.PolicyFromConfig(e.cfg.Permissions),
		Recorder:      e.recorder(),
		AfterTurn:     e.push,
		Checkpoints:   checkpoints.New(e.db),
		Audit:         e.auditLog(),
		ContextWindow: e.contextWindow,

		TestCommand:     e.testCommand,
		TestMaxAttempts: e.cfg.TestMaxAttempts,
	}
}

// pickModel settles the session's model from the workspace's available list:
// the user's choice when it is available, else the operator's default, else
// the first available model. Without a user choice the operator's default
// comes before the built-in fallback.
func pickModel(current string, chosen, found bool, operatorDefault, first string, warn io.Writer) string {
	if found && (chosen || operatorDefault == "") {
		return current
	}
	next := operatorDefault
	if next == "" {
		next = first
	}
	if next == "" || next == current {
		return current
	}
	if chosen {
		fmt.Fprintf(warn, "  (model %q unavailable here — using %q)\n", current, next)
	}
	return next
}
