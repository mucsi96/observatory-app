package main

import (
	"context"
	"fmt"
	"sort"
	"time"
)

type DependencyUpdate struct {
	Run     *Run           `json:"run"`
	MRs     []DependencyMR `json:"mrs"`
	Outcome string         `json:"outcome"`
	Error   string         `json:"error,omitempty"`
}

type DependencyMR struct {
	Number int    `json:"number"`
	Title  string `json:"title"`
	URL    string `json:"url"`
	State  string `json:"state"`
}

// Dependabot version updates run as a dynamic GitHub Actions workflow. Workflows
// are discovered separately from the short deployment run history: weekly
// Dependabot runs can easily be displaced by delivery and review workflows.
const dependabotWorkflowPath = "dynamic/dependabot/dependabot-updates"
const dependabotLogin = "dependabot[bot]"

func (d *Dashboard) dependencyUpdate(ctx context.Context, repo string) (*DependencyUpdate, error) {
	result := &DependencyUpdate{MRs: []DependencyMR{}, Outcome: "unknown"}
	base := d.githubURL + "/repos/" + repo
	var workflowID int64
	for page := 1; ; page++ {
		var data struct {
			Workflows []struct {
				ID   int64
				Path string
			}
		}
		if err := getJSON(ctx, d.github, fmt.Sprintf("%s/actions/workflows?per_page=100&page=%d", base, page), d.githubToken, &data); err != nil {
			return result, err
		}
		for _, workflow := range data.Workflows {
			if workflow.Path == dependabotWorkflowPath {
				workflowID = workflow.ID
				break
			}
		}
		if workflowID != 0 || len(data.Workflows) < 100 {
			break
		}
	}
	if workflowID == 0 {
		return result, nil
	}
	var data struct {
		Runs []struct {
			Status, Conclusion string
			HTMLURL            string `json:"html_url"`
			CreatedAt          string `json:"created_at"`
			RunStartedAt       string `json:"run_started_at"`
			UpdatedAt          string `json:"updated_at"`
		} `json:"workflow_runs"`
	}
	if err := getJSON(ctx, d.github, fmt.Sprintf("%s/actions/workflows/%d/runs?per_page=1", base, workflowID), d.githubToken, &data); err != nil {
		return result, err
	}
	if len(data.Runs) == 0 {
		return result, nil
	}
	run := data.Runs[0]
	status := run.Status
	if status == "completed" {
		status = run.Conclusion
	}
	result.Run = &Run{Status: status, URL: run.HTMLURL, UpdatedAt: run.UpdatedAt}
	if run.Status != "completed" {
		result.Outcome = "pending"
		return result, nil
	}
	startedAt := run.RunStartedAt
	if startedAt == "" {
		startedAt = run.CreatedAt
	}
	start, err := time.Parse(time.RFC3339, startedAt)
	if err != nil {
		return result, fmt.Errorf("dependency run start unavailable")
	}
	end, err := time.Parse(time.RFC3339, run.UpdatedAt)
	if err != nil || end.Before(start) {
		return result, fmt.Errorf("dependency run end unavailable")
	}
	within := func(t time.Time) bool { return !t.Before(start) && !t.After(end) }
	// Dependabot leaves no PR evidence outside its own PRs, so attribute
	// Dependabot-authored PRs created or updated during the run window to it.
	created, updated := false, false
	for page := 1; ; page++ {
		var prs []struct {
			Number    int
			Title     string
			State     string
			HTMLURL   string  `json:"html_url"`
			MergedAt  *string `json:"merged_at"`
			CreatedAt string  `json:"created_at"`
			UpdatedAt string  `json:"updated_at"`
			User      struct{ Login string }
		}
		if err := getJSON(ctx, d.github, fmt.Sprintf("%s/pulls?state=all&sort=updated&direction=desc&per_page=100&page=%d", base, page), d.githubToken, &prs); err != nil {
			return result, err
		}
		older := false
		for _, pr := range prs {
			updatedAt, err := time.Parse(time.RFC3339, pr.UpdatedAt)
			if err != nil {
				return result, fmt.Errorf("invalid dependency PR timestamp")
			}
			if updatedAt.Before(start) {
				older = true
				break
			}
			if pr.User.Login != dependabotLogin {
				continue
			}
			createdAt, err := time.Parse(time.RFC3339, pr.CreatedAt)
			if err != nil {
				return result, fmt.Errorf("invalid dependency PR timestamp")
			}
			isCreated := within(createdAt)
			if !isCreated && (!createdAt.Before(start) || !within(updatedAt)) {
				continue
			}
			created = created || isCreated
			updated = updated || !isCreated
			state := pr.State
			if pr.MergedAt != nil {
				state = "merged"
			}
			result.MRs = append(result.MRs, DependencyMR{Number: pr.Number, Title: pr.Title, URL: fmt.Sprintf("https://github.com/%s/pull/%d", repo, pr.Number), State: state})
		}
		if older || len(prs) < 100 {
			break
		}
	}
	sort.Slice(result.MRs, func(i, j int) bool { return result.MRs[i].Number < result.MRs[j].Number })
	result.Outcome = "no PR created"
	if len(result.MRs) > 0 {
		result.Outcome = "PR created"
		if updated {
			result.Outcome = "PR updated"
		}
		if created && updated {
			result.Outcome = "PRs created and updated"
		}
	}
	return result, nil
}
