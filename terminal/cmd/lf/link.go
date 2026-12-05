package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/layerflow/terminal/internal/cloud"
	"github.com/layerflow/terminal/internal/config"
	"github.com/layerflow/terminal/internal/link"
)

func newLinkCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "link [projectId]",
		Short: "Link this folder to a LayerFlow project",
		Long: `Link the current folder to a LayerFlow project by writing
.layerflow/project.json (project id, workspace id, name — never secrets).

With no argument, pick the project from a list. Once linked, every lf
session here loads the project's shared context (brief, memories, recent
results) and syncs its conversations to that project.`,
		Args: cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			client, err := apiClient()
			if err != nil {
				return err
			}
			dir, err := os.Getwd()
			if err != nil {
				return err
			}
			id := ""
			if len(args) == 1 {
				id = args[0]
			}
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			l, err := linkProject(ctx, client, dir, id, os.Stdin, os.Stdout)
			if err != nil {
				return err
			}
			fmt.Printf("Linked %s (%s) → %s\n", l.Name, l.ProjectID, link.Path("."))
			fmt.Println("Run `lf` here to start the agent with this project's context.")
			if cfg, cerr := config.Load(dir); cerr == nil && isTerminal(os.Stdin) {
				offerIndex(context.Background(), client, cfg, dir, l.ProjectID, os.Stdin, os.Stdout)
			} else if cerr == nil && cfg.AutoIndex() {
				fmt.Println("Run `lf index --dry-run` to preview, then `lf index`, to make this project's code searchable.")
			}
			return nil
		},
	}
}

func newInitCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "init [name]",
		Short: "Create a LayerFlow project for this folder and link it",
		Long: `Create a new LayerFlow project (default name: the folder name) and link
the current folder to it by writing .layerflow/project.json.`,
		Args: cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			description, _ := cmd.Flags().GetString("description")
			brief, _ := cmd.Flags().GetString("brief")
			force, _ := cmd.Flags().GetBool("force")
			client, err := apiClient()
			if err != nil {
				return err
			}
			dir, err := os.Getwd()
			if err != nil {
				return err
			}
			name := filepath.Base(dir)
			if len(args) == 1 {
				name = args[0]
			}
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			l, err := initProject(ctx, client, dir, name, description, brief, force)
			if err != nil {
				return err
			}
			fmt.Printf("Created project %s (%s) and linked it → %s\n", l.Name, l.ProjectID, link.Path("."))
			fmt.Println("Add a brief in the web app (or with --brief) so every surface shares it. Run `lf` to start.")
			return nil
		},
	}
	cmd.Flags().String("description", "", "Short project description")
	cmd.Flags().String("brief", "", "Project brief: requirements and notes shared with chat and agents")
	cmd.Flags().Bool("force", false, "Replace an existing link in this folder")
	return cmd
}

// apiClient returns a cloud client authenticated with the stored key.
func apiClient() (*cloud.Client, error) {
	cfg, err := config.Load("")
	if err != nil {
		return nil, fmt.Errorf("load config: %w", err)
	}
	key, err := cloud.ResolveAPIKey(cfg)
	if err != nil {
		return nil, err
	}
	return cloud.NewClient(cloud.ResolveBaseURL(cfg), key), nil
}

// projectAPI is the part of the cloud client link/init use.
type projectAPI interface {
	ListProjects(ctx context.Context) ([]cloud.Project, error)
	QuickCreateProject(ctx context.Context, name, description, brief string) (*cloud.Project, error)
}

// linkProject links dir to the project with the given id (or exact name), or
// asks the user to pick one when id is empty.
func linkProject(ctx context.Context, c projectAPI, dir, id string, in io.Reader, out io.Writer) (*link.Link, error) {
	projects, err := c.ListProjects(ctx)
	if err != nil {
		return nil, err
	}
	var chosen *cloud.Project
	if id = strings.TrimSpace(id); id != "" {
		for i := range projects {
			if projects[i].ID == id || projects[i].Name == id {
				chosen = &projects[i]
				break
			}
		}
		if chosen == nil {
			return nil, fmt.Errorf("no project %q in this workspace (run `lf link` to pick one, or `lf init` to create one)", id)
		}
	} else {
		chosen, err = pickProject(projects, in, out)
		if err != nil {
			return nil, err
		}
	}
	l := link.Link{ProjectID: chosen.ID, WorkspaceID: chosen.WorkspaceID, Name: chosen.Name}
	if err := link.Write(dir, l); err != nil {
		return nil, err
	}
	return link.Read(dir)
}

// pickProject prints a numbered list and reads the user's choice.
func pickProject(projects []cloud.Project, in io.Reader, out io.Writer) (*cloud.Project, error) {
	if len(projects) == 0 {
		return nil, errors.New("this workspace has no projects yet — run `lf init` to create one")
	}
	fmt.Fprintln(out, "Projects in this workspace:")
	for i, p := range projects {
		fmt.Fprintf(out, "  %2d) %s  (%s)\n", i+1, p.Name, p.ID)
	}
	fmt.Fprintf(out, "Link which project? [1-%d]: ", len(projects))
	line, err := bufio.NewReader(in).ReadString('\n')
	if err != nil && strings.TrimSpace(line) == "" {
		return nil, errors.New("no project chosen (pass the project id: lf link <projectId>)")
	}
	n, err := strconv.Atoi(strings.TrimSpace(line))
	if err != nil || n < 1 || n > len(projects) {
		return nil, fmt.Errorf("invalid choice %q", strings.TrimSpace(line))
	}
	return &projects[n-1], nil
}

// initProject creates a project through quick-create and links dir to it.
func initProject(ctx context.Context, c projectAPI, dir, name, description, brief string, force bool) (*link.Link, error) {
	if existing, err := link.Read(dir); err == nil && !force {
		return nil, fmt.Errorf("this folder is already linked to %s (%s); use `lf link` to switch or --force to replace", existing.Name, existing.ProjectID)
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, errors.New("project name is required")
	}
	p, err := c.QuickCreateProject(ctx, name, description, brief)
	if err != nil {
		return nil, err
	}
	if p.Name == "" {
		p.Name = name
	}
	if err := link.Write(dir, link.Link{ProjectID: p.ID, WorkspaceID: p.WorkspaceID, Name: p.Name}); err != nil {
		return nil, err
	}
	return link.Read(dir)
}
