package main

import (
	"context"
	"fmt"
	"sort"
	"time"
)

type DependencyUpdate struct {
	Run *Run           `json:"run"`
	MRs []DependencyMR `json:"mrs"`
	// ActivityRun links the earlier batch the MRs were attributed to when the
	// latest batch (Run) changed no PR, e.g. a follow-up run after a merge.
	ActivityRun *Run   `json:"activityRun,omitempty"`
	Outcome     string `json:"outcome"`
	Error       string `json:"error,omitempty"`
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

// Dependabot opens or pushes a PR a moment after its job reports completion,
// so a PR created a second after the batch's last updated_at still belongs to it.
const dependabotAttributionSlack = 2 * time.Minute

// Merging a Dependabot PR, commenting on it or pushing to the default branch
// starts follow-up batches that usually change nothing. Look back over a
// bounded number of earlier batches for the latest one that did change a PR.
const dependabotMaxEarlierBatches = 10
const dependabotMaxRunPages = 10

// Higher ranks are worse; unlisted non-success conclusions rank just above success.
var dependabotConclusionRank = []string{"success", "skipped", "neutral", "", "stale", "cancelled", "action_required", "timed_out", "startup_failure", "failure"}

type dependabotRun struct {
	Status, Conclusion string
	HTMLURL            string `json:"html_url"`
	CreatedAt          string `json:"created_at"`
	RunStartedAt       string `json:"run_started_at"`
	UpdatedAt          string `json:"updated_at"`
}

type dependabotPull struct {
	Number    int
	Title     string
	State     string
	HTMLURL   string  `json:"html_url"`
	MergedAt  *string `json:"merged_at"`
	CreatedAt string  `json:"created_at"`
	UpdatedAt string  `json:"updated_at"`
	User      struct{ Login string }
	created   time.Time
	updated   time.Time
}

// dependabotBatch is one logical update: runs created within
// dependabotBatchWindow of the batch's newest run.
type dependabotBatch struct {
	run        *Run
	start, end time.Time
	pending    bool
}

func conclusionRank(conclusion string) int {
	for i, c := range dependabotConclusionRank {
		if c == conclusion {
			return i
		}
	}
	return 3
}

// newDependabotBatch combines sibling runs: worst status (or pending), earliest
// start to latest end, linked through the newest run.
func newDependabotBatch(runs []dependabotRun) (*dependabotBatch, error) {
	var start, end time.Time
	status, rank, pending := "success", 0, false
	for _, run := range runs {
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
			return nil, fmt.Errorf("dependency run start unavailable")
		}
		runEnd, err := time.Parse(time.RFC3339, run.UpdatedAt)
		if err != nil || runEnd.Before(runStart) {
			return nil, fmt.Errorf("dependency run end unavailable")
		}
		if start.IsZero() || runStart.Before(start) {
			start = runStart
		}
		if runEnd.After(end) {
			end = runEnd
		}
	}
	updatedAt := runs[0].UpdatedAt
	if !pending {
		updatedAt = end.UTC().Format(time.RFC3339)
	}
	return &dependabotBatch{run: &Run{Status: status, URL: runs[0].HTMLURL, UpdatedAt: updatedAt}, start: start, end: end, pending: pending}, nil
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

	// Runs are paged lazily: a batch is only complete once a run older than
	// its window (or the end of history) has been seen.
	var runs []dependabotRun
	var created []time.Time
	runPage, runsDone := 0, false
	fetchRuns := func() error {
		runPage++
		var batch struct {
			Runs []dependabotRun `json:"workflow_runs"`
		}
		if err := getJSON(ctx, d.github, fmt.Sprintf("%s/actions/workflows/%d/runs?per_page=%d&page=%d", base, workflowID, dependabotRunPage, runPage), d.githubToken, &batch); err != nil {
			return err
		}
		for _, run := range batch.Runs {
			t, err := time.Parse(time.RFC3339, run.CreatedAt)
			if err != nil {
				return fmt.Errorf("dependency run start unavailable")
			}
			runs = append(runs, run)
			created = append(created, t)
		}
		runsDone = len(batch.Runs) < dependabotRunPage
		return nil
	}
	nextBatch := func(from int) ([]dependabotRun, error) {
		for from >= len(runs) && !runsDone {
			if err := fetchRuns(); err != nil {
				return nil, err
			}
		}
		if from >= len(runs) {
			return nil, nil
		}
		to := from
		for {
			for to < len(runs) && created[from].Sub(created[to]) <= dependabotBatchWindow {
				to++
			}
			if to < len(runs) || runsDone {
				return runs[from:to], nil
			}
			if err := fetchRuns(); err != nil {
				return nil, err
			}
		}
	}

	// PRs sorted by most recent update are paged lazily down to the oldest
	// batch start inspected; a PR's updated_at only selects candidates.
	var prs []dependabotPull
	prPage, prsDone := 0, false
	prsSince := func(start time.Time) error {
		for !prsDone && (len(prs) == 0 || !prs[len(prs)-1].updated.Before(start)) {
			prPage++
			var page []dependabotPull
			if err := getJSON(ctx, d.github, fmt.Sprintf("%s/pulls?state=all&sort=updated&direction=desc&per_page=100&page=%d", base, prPage), d.githubToken, &page); err != nil {
				return err
			}
			for _, pr := range page {
				var err error
				if pr.updated, err = time.Parse(time.RFC3339, pr.UpdatedAt); err != nil {
					return fmt.Errorf("invalid dependency PR timestamp")
				}
				if pr.created, err = time.Parse(time.RFC3339, pr.CreatedAt); err != nil {
					return fmt.Errorf("invalid dependency PR timestamp")
				}
				prs = append(prs, pr)
			}
			prsDone = len(page) < 100
		}
		return nil
	}
	pushes := map[int][]time.Time{}

	var latest *dependabotBatch
	newer := time.Time{}
	offset := 0
	// The latest batch plus up to dependabotMaxEarlierBatches earlier ones.
	for i := 0; i <= dependabotMaxEarlierBatches; i++ {
		if i > 0 && runPage >= dependabotMaxRunPages {
			break
		}
		batchRuns, err := nextBatch(offset)
		if err != nil {
			return result, err
		}
		if len(batchRuns) == 0 {
			break
		}
		offset += len(batchRuns)
		batch, err := newDependabotBatch(batchRuns)
		if err != nil {
			return result, err
		}
		if latest == nil {
			latest = batch
			result.Run = batch.run
			if batch.pending {
				result.Outcome = "pending"
				return result, nil
			}
		}
		batchCreated := created[offset-len(batchRuns)]
		if batch.pending {
			newer = batchCreated
			continue
		}
		// Extend the window by the attribution slack, but never into the next
		// newer batch, which owns its own activity.
		end := batch.end.Add(dependabotAttributionSlack)
		if !newer.IsZero() && newer.Before(end) {
			end = newer
		}
		newer = batchCreated
		mrs, isCreated, isUpdated, err := d.attributeDependabotPRs(ctx, base, repo, batch.start, end, prsSince, &prs, pushes)
		if err != nil {
			return result, err
		}
		if len(mrs) == 0 {
			continue
		}
		result.MRs = mrs
		if batch != latest {
			result.ActivityRun = batch.run
		}
		result.Outcome = "PR created"
		if isUpdated {
			result.Outcome = "PR updated"
		}
		if isCreated && isUpdated {
			result.Outcome = "PRs created and updated"
		}
		return result, nil
	}
	if latest != nil {
		result.Outcome = "no PR created"
	}
	return result, nil
}

// attributeDependabotPRs links dependabot[bot] PRs created during [start, end],
// or pushed to by Dependabot during it, to that window.
func (d *Dashboard) attributeDependabotPRs(ctx context.Context, base, repo string, start, end time.Time, prsSince func(time.Time) error, prs *[]dependabotPull, pushes map[int][]time.Time) ([]DependencyMR, bool, bool, error) {
	within := func(t time.Time) bool { return !t.Before(start) && !t.After(end) }
	if err := prsSince(start); err != nil {
		return nil, false, false, err
	}
	mrs := []DependencyMR{}
	created, updated := false, false
	for _, pr := range *prs {
		if pr.updated.Before(start) {
			break
		}
		if pr.User.Login != dependabotLogin {
			continue
		}
		isCreated := within(pr.created)
		if !isCreated {
			if !pr.created.Before(start) {
				continue
			}
			times, ok := pushes[pr.Number]
			if !ok {
				var err error
				if times, err = d.dependabotPushes(ctx, base, pr.Number); err != nil {
					return nil, false, false, err
				}
				pushes[pr.Number] = times
			}
			pushed := false
			for _, t := range times {
				pushed = pushed || within(t)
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
		mrs = append(mrs, DependencyMR{Number: pr.Number, Title: pr.Title, URL: fmt.Sprintf("https://github.com/%s/pull/%d", repo, pr.Number), State: state})
	}
	sort.Slice(mrs, func(i, j int) bool { return mrs[i].Number < mrs[j].Number })
	return mrs, created, updated, nil
}

// dependabotPushes lists when Dependabot updated an existing PR, from its issue
// timeline, which keeps immutable, timestamped history: Dependabot updates PRs
// by force-pushing a rebased or regenerated branch (head_ref_force_pushed by
// dependabot[bot]) or, less commonly, by adding commits it authored.
func (d *Dashboard) dependabotPushes(ctx context.Context, base string, number int) ([]time.Time, error) {
	result := []time.Time{}
	for page := 1; ; page++ {
		var events []struct {
			Event     string
			CreatedAt string `json:"created_at"`
			Actor     *struct{ Login string }
			Author    *struct{ Name string }
			Committer *struct{ Date string }
		}
		if err := getJSON(ctx, d.github, fmt.Sprintf("%s/issues/%d/timeline?per_page=100&page=%d", base, number, page), d.githubToken, &events); err != nil {
			return nil, err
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
				return nil, fmt.Errorf("invalid dependency PR timeline timestamp")
			}
			result = append(result, t)
		}
		if len(events) < 100 {
			return result, nil
		}
	}
}
