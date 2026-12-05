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
const dependabotRunPage = 20
const dependabotBatchWindow = 10 * time.Minute

// Higher ranks are worse; unlisted non-success conclusions rank just above success.
var dependabotConclusionRank = []string{"success", "skipped", "neutral", "", "stale", "cancelled", "action_required", "timed_out", "startup_failure", "failure"}

type dependabotRun struct {
	Status, Conclusion string
	HTMLURL            string `json:"html_url"`
	CreatedAt          string `json:"created_at"`
	RunStartedAt       string `json:"run_started_at"`
	UpdatedAt          string `json:"updated_at"`
}

func conclusionRank(conclusion string) int {
	for i, c := range dependabotConclusionRank {
		if c == conclusion {
			return i
		}
	}
	return 3
}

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
	var data struct{ Runs []dependabotRun }
	// One schedule starts a separate run per ecosystem/directory (plus
	// follow-ups) within seconds, so runs created within dependabotBatchWindow
	// of the latest one form a single logical update: worst status, earliest
	// start to latest end, linked through the latest run. Page until the batch
	// boundary so large batches are never truncated.
	var latest time.Time
	for page := 1; ; page++ {
		var batch struct {
			Runs []dependabotRun `json:"workflow_runs"`
		}
		if err := getJSON(ctx, d.github, fmt.Sprintf("%s/actions/workflows/%d/runs?per_page=%d&page=%d", base, workflowID, dependabotRunPage, page), d.githubToken, &batch); err != nil {
			return result, err
		}
		if len(batch.Runs) == 0 {
			break
		}
		if page == 1 {
			var err error
			if latest, err = time.Parse(time.RFC3339, batch.Runs[0].CreatedAt); err != nil {
				return result, fmt.Errorf("dependency run start unavailable")
			}
		}
		data.Runs = append(data.Runs, batch.Runs...)
		last, err := time.Parse(time.RFC3339, batch.Runs[len(batch.Runs)-1].CreatedAt)
		if err != nil {
			return result, fmt.Errorf("dependency run start unavailable")
		}
		if len(batch.Runs) < dependabotRunPage || latest.Sub(last) > dependabotBatchWindow {
			break
		}
	}
	if len(data.Runs) == 0 {
		return result, nil
	}
	var start, end time.Time
	status, rank, pending := "success", 0, false
	for _, run := range data.Runs {
		createdAt, err := time.Parse(time.RFC3339, run.CreatedAt)
		if err != nil {
			return result, fmt.Errorf("dependency run start unavailable")
		}
		if latest.Sub(createdAt) > dependabotBatchWindow {
			break
		}
		if run.Status != "completed" {
			if !pending {
				status = run.Status
			}
			pending = true
			continue
		}
		if r := conclusionRank(run.Conclusion); r > rank && !pending {
			status, rank = run.Conclusion, r
		}
		startedAt := run.RunStartedAt
		if startedAt == "" {
			startedAt = run.CreatedAt
		}
		runStart, err := time.Parse(time.RFC3339, startedAt)
		if err != nil {
			return result, fmt.Errorf("dependency run start unavailable")
		}
		runEnd, err := time.Parse(time.RFC3339, run.UpdatedAt)
		if err != nil || runEnd.Before(runStart) {
			return result, fmt.Errorf("dependency run end unavailable")
		}
		if start.IsZero() || runStart.Before(start) {
			start = runStart
		}
		if runEnd.After(end) {
			end = runEnd
		}
	}
	updatedAt := data.Runs[0].UpdatedAt
	if !pending {
		updatedAt = end.UTC().Format(time.RFC3339)
	}
	result.Run = &Run{Status: status, URL: data.Runs[0].HTMLURL, UpdatedAt: updatedAt}
	if pending {
		result.Outcome = "pending"
		return result, nil
	}
	within := func(t time.Time) bool { return !t.Before(start) && !t.After(end) }
	// Dependabot leaves no PR evidence outside its own PRs, so attribute
	// Dependabot-authored PRs created during the run window, or pushed to by
	// Dependabot during it, to the run. A PR's updated_at only selects
	// candidates: merges, comments or edits after the run move it forward.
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
			if !isCreated {
				if !createdAt.Before(start) {
					continue
				}
				pushed, err := d.dependabotPushedDuring(ctx, base, pr.Number, within)
				if err != nil {
					return result, err
				}
				if !pushed {
					continue
				}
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

// dependabotPushedDuring confirms an update of an existing PR from its issue
// timeline, which keeps immutable, timestamped history: Dependabot updates PRs
// by force-pushing a rebased or regenerated branch (head_ref_force_pushed by
// dependabot[bot]) or, less commonly, by adding commits it authored.
func (d *Dashboard) dependabotPushedDuring(ctx context.Context, base string, number int, within func(time.Time) bool) (bool, error) {
	for page := 1; ; page++ {
		var events []struct {
			Event     string
			CreatedAt string `json:"created_at"`
			Actor     *struct{ Login string }
			Author    *struct{ Name string }
			Committer *struct{ Date string }
		}
		if err := getJSON(ctx, d.github, fmt.Sprintf("%s/issues/%d/timeline?per_page=100&page=%d", base, number, page), d.githubToken, &events); err != nil {
			return false, err
		}
		for _, event := range events {
			at := ""
			switch {
			case event.Event == "head_ref_force_pushed" && event.Actor != nil && event.Actor.Login == dependabotLogin:
				at = event.CreatedAt
			case event.Event == "committed" && event.Author != nil && event.Author.Name == dependabotLogin && event.Committer != nil:
				at = event.Committer.Date
			default:
				continue
			}
			t, err := time.Parse(time.RFC3339, at)
			if err != nil {
				return false, fmt.Errorf("invalid dependency PR timeline timestamp")
			}
			if within(t) {
				return true, nil
			}
		}
		if len(events) < 100 {
			return false, nil
		}
	}
}
