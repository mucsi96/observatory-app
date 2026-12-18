package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const dependabotWorkflow = `{"id":12,"path":"dynamic/dependabot/dependabot-updates","name":"Dependabot Updates"}`

func dependabotPR(number int, login, created, updated string, merged bool) string {
	mergedAt := "null"
	if merged {
		mergedAt = `"2026-10-01T11:00:00Z"`
	}
	return fmt.Sprintf(`{"number":%d,"title":"PR %d","state":"closed","html_url":"https://github.com/o/r/pull/%d","merged_at":%s,"created_at":%q,"updated_at":%q,"user":{"login":%q}}`, number, number, number, mergedAt, created, updated, login)
}

func batchRun(id int, status, conclusion, started, updated string) string {
	return fmt.Sprintf(`{"id":%d,"status":%q,"conclusion":%q,"html_url":"https://github.com/o/r/actions/runs/%d","created_at":%q,"run_started_at":%q,"updated_at":%q}`, id, status, conclusion, id, started, started, updated)
}

// weeklyRunDay is the start of the i-th single-run weekly batch, newest first.
func weeklyRunDay(i int) string {
	return time.Date(2026, 10, 28, 10, 0, 0, 0, time.UTC).AddDate(0, 0, -7*i).Format(time.RFC3339)
}

func weeklyRuns(n int) []string {
	runs := []string{}
	for i := 0; i < n; i++ {
		runs = append(runs, batchRun(100-i, "completed", "success", weeklyRunDay(i), weeklyRunDay(i)))
	}
	return runs
}

func TestDependencyRunEvidence(t *testing.T) {
	const (
		before = "2026-09-24T10:00:00Z"
		during = "2026-10-01T10:05:00Z"
		after  = "2026-10-01T12:00:00Z"
		bot    = "dependabot[bot]"
	)
	for _, tc := range []struct {
		name, status, failPath, outcome, startedAt string
		prs, runs                                  []string
		runPages                                   [][]string
		runStatus, runURL, runUpdated, activityURL string
		want                                       []int
		noRun, noWorkflow, paginate, fail          bool
	}{
		{name: "created PR", prs: []string{dependabotPR(42, bot, during, during, true)}, outcome: "PR created", want: []int{42}},
		{name: "workflow pagination", paginate: true, prs: []string{dependabotPR(42, bot, during, during, true)}, outcome: "PR created", want: []int{42}},
		{name: "updated existing PR", prs: []string{dependabotPR(42, bot, before, during, true)}, outcome: "PR updated", want: []int{42}},
		{name: "updated PR merged after run completes stays PR updated", prs: []string{dependabotPR(42, bot, before, after, true)}, outcome: "PR updated", want: []int{42}},
		{name: "update from commits authored by Dependabot", prs: []string{dependabotPR(46, bot, before, during, true)}, outcome: "PR updated", want: []int{46}},
		{name: "touched without a Dependabot push ignored", prs: []string{dependabotPR(47, bot, before, during, false)}, outcome: "no PR created"},
		{name: "timeline lookup fails", failPath: "/repos/o/r/issues/42/timeline", prs: []string{dependabotPR(42, bot, before, during, true)}, outcome: "unknown", fail: true},
		{name: "created and updated", prs: []string{dependabotPR(43, bot, before, during, false), dependabotPR(42, bot, during, during, true)}, outcome: "PRs created and updated", want: []int{42, 43}},
		{name: "created_at fallback for run start", startedAt: "-", prs: []string{dependabotPR(42, bot, during, during, true)}, outcome: "PR created", want: []int{42}},
		{name: "other authors ignored", prs: []string{dependabotPR(42, "someone", during, during, false)}, outcome: "no PR created"},
		{name: "activity after the run ignored", prs: []string{dependabotPR(44, bot, after, after, false), dependabotPR(47, bot, before, after, false)}, outcome: "no PR created"},
		{name: "PRs older than the run stop paging", prs: []string{dependabotPR(41, bot, before, before, false)}, outcome: "no PR created"},
		{name: "no PRs despite workflow success", outcome: "no PR created"},
		{name: "sibling batch run creates PR", runs: []string{
			batchRun(9, "completed", "success", "2026-10-01T10:00:20Z", "2026-10-01T10:01:00Z"),
			batchRun(8, "completed", "success", "2026-10-01T10:00:15Z", "2026-10-01T10:00:50Z"),
			batchRun(7, "completed", "failure", "2026-10-01T09:58:00Z", "2026-10-01T10:10:00Z"),
			batchRun(6, "completed", "failure", "2026-09-24T10:00:00Z", "2026-09-24T10:10:00Z"),
		}, prs: []string{dependabotPR(42, bot, during, during, true)}, outcome: "PR created", want: []int{42}, runStatus: "failure", runURL: "https://github.com/o/r/actions/runs/9", runUpdated: "2026-10-01T10:10:00Z"},
		{name: "batch window stops at previous schedule", runs: []string{
			batchRun(9, "completed", "success", "2026-10-01T10:08:00Z", "2026-10-01T10:09:00Z"),
			batchRun(6, "completed", "failure", "2026-10-01T09:30:00Z", "2026-10-01T10:06:00Z"),
		}, prs: []string{dependabotPR(42, bot, during, during, true)}, outcome: "PR created", want: []int{42}, runStatus: "success", runURL: "https://github.com/o/r/actions/runs/9", activityURL: "https://github.com/o/r/actions/runs/6"},
		// Real timings: merging a Dependabot PR starts a follow-up batch that changes
		// nothing; the PR comes from the scheduled batch before it.
		{name: "follow-up batch after merge keeps earlier PR activity", runs: []string{
			batchRun(9, "completed", "success", "2026-10-01T10:12:27Z", "2026-10-01T10:13:36Z"),
			batchRun(8, "completed", "success", "2026-10-01T10:12:27Z", "2026-10-01T10:13:07Z"),
			batchRun(7, "completed", "success", "2026-10-01T09:52:59Z", "2026-10-01T09:58:03Z"),
		}, prs: []string{dependabotPR(42, bot, "2026-10-01T09:58:04Z", "2026-10-01T10:30:51Z", true)}, outcome: "PR created", want: []int{42}, runStatus: "success", runURL: "https://github.com/o/r/actions/runs/9", runUpdated: "2026-10-01T10:13:36Z", activityURL: "https://github.com/o/r/actions/runs/7"},
		{name: "PR opened just after the run reports completion", prs: []string{dependabotPR(42, bot, "2026-10-01T10:10:01Z", "2026-10-01T10:10:01Z", true)}, outcome: "PR created", want: []int{42}},
		{name: "PR opened well after the run ignored", prs: []string{dependabotPR(42, bot, "2026-10-01T10:12:01Z", "2026-10-01T10:12:01Z", false)}, outcome: "no PR created"},
		{name: "lookback includes the tenth earlier batch", runs: weeklyRuns(dependabotMaxEarlierBatches + 2), prs: []string{dependabotPR(42, bot, weeklyRunDay(dependabotMaxEarlierBatches), weeklyRunDay(dependabotMaxEarlierBatches), true)}, outcome: "PR created", want: []int{42}, activityURL: fmt.Sprintf("https://github.com/o/r/actions/runs/%d", 100-dependabotMaxEarlierBatches)},
		{name: "lookback is bounded", runs: weeklyRuns(dependabotMaxEarlierBatches + 2), prs: []string{dependabotPR(42, bot, weeklyRunDay(dependabotMaxEarlierBatches+1), weeklyRunDay(dependabotMaxEarlierBatches+1), true)}, outcome: "no PR created"},
		{name: "pending latest batch does not look back", runs: []string{
			batchRun(9, "in_progress", "", "2026-10-01T10:12:27Z", "2026-10-01T10:13:36Z"),
			batchRun(7, "completed", "success", "2026-10-01T09:52:59Z", "2026-10-01T09:58:03Z"),
		}, outcome: "pending", runStatus: "in_progress"},
		{name: "pending sibling keeps batch pending", runs: []string{
			batchRun(9, "completed", "failure", "2026-10-01T10:00:20Z", "2026-10-01T10:01:00Z"),
			batchRun(8, "in_progress", "", "2026-10-01T10:00:15Z", "2026-10-01T10:00:50Z"),
		}, outcome: "pending", runStatus: "in_progress"},
		{name: "batch larger than one page includes later pages", runPages: [][]string{
			func() []string {
				runs := make([]string, 20)
				for i := range runs {
					runs[i] = batchRun(100-i, "completed", "success", "2026-10-01T10:00:30Z", "2026-10-01T10:01:00Z")
				}
				return runs
			}(),
			{
				batchRun(50, "completed", "failure", "2026-10-01T10:00:10Z", "2026-10-01T10:10:00Z"),
				batchRun(6, "completed", "success", "2026-09-24T10:00:00Z", "2026-09-24T10:10:00Z"),
			},
		}, prs: []string{dependabotPR(42, bot, during, during, true)}, outcome: "PR created", want: []int{42}, runStatus: "failure", runURL: "https://github.com/o/r/actions/runs/100", runUpdated: "2026-10-01T10:10:00Z"},
		{name: "running", status: "in_progress", outcome: "pending"},
		{name: "no runs never falls back to old PR", noRun: true, outcome: "unknown"},
		{name: "no workflow", noWorkflow: true, outcome: "unknown"},
		{name: "PR listing fails", failPath: "/repos/o/r/pulls", outcome: "unknown", fail: true},
		{name: "run listing fails", failPath: "/repos/o/r/actions/workflows/12/runs", outcome: "unknown", fail: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pullPages := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer secret" {
					t.Error("missing credential")
				}
				if r.URL.Path == tc.failPath {
					w.WriteHeader(410)
					return
				}
				switch r.URL.Path {
				case "/repos/o/r/actions/workflows":
					if tc.noWorkflow {
						fmt.Fprint(w, `{"workflows":[{"id":1,"path":".github/workflows/pipeline.yml"}]}`)
					} else if tc.paginate && r.URL.Query().Get("page") == "1" {
						fmt.Fprintf(w, `{"workflows":[%s]}`, strings.TrimSuffix(strings.Repeat(`{"id":1,"path":".github/workflows/pipeline.yml"},`, 100), ","))
					} else {
						fmt.Fprintf(w, `{"workflows":[%s]}`, dependabotWorkflow)
					}
				case "/repos/o/r/actions/workflows/12/runs":
					if tc.runPages != nil {
						page := 0
						fmt.Sscan(r.URL.Query().Get("page"), &page)
						if page < 1 || page > len(tc.runPages) {
							t.Errorf("paged past the batch boundary: %s", r.URL.RawQuery)
							fmt.Fprint(w, `{"workflow_runs":[]}`)
							return
						}
						fmt.Fprintf(w, `{"workflow_runs":[%s]}`, strings.Join(tc.runPages[page-1], ","))
						return
					}
					if tc.runs != nil {
						fmt.Fprintf(w, `{"workflow_runs":[%s]}`, strings.Join(tc.runs, ","))
						return
					}
					if r.URL.Query().Get("per_page") != "20" {
						t.Error("must query latest run")
					}
					if tc.noRun {
						fmt.Fprint(w, `{"workflow_runs":[]}`)
						return
					}
					status := tc.status
					if status == "" {
						status = "completed"
					}
					started := `,"run_started_at":"2026-10-01T10:00:00Z"`
					if tc.startedAt == "-" {
						started = ""
					}
					fmt.Fprintf(w, `{"workflow_runs":[{"id":7,"status":%q,"conclusion":"success","html_url":"https://github.com/o/r/actions/runs/7","created_at":"2026-10-01T10:00:00Z"%s,"updated_at":"2026-10-01T10:10:00Z"}]}`, status, started)
				case "/repos/o/r/pulls":
					q := r.URL.Query()
					if q.Get("state") != "all" || q.Get("sort") != "updated" || q.Get("direction") != "desc" || q.Get("per_page") != "100" {
						t.Errorf("unexpected PR query: %s", r.URL.RawQuery)
					}
					pullPages++
					prs := append(append([]string{}, tc.prs...), dependabotPR(1, bot, before, before, false))
					if tc.name == "PRs older than the run stop paging" {
						prs = make([]string, 100)
						for i := range prs {
							prs[i] = dependabotPR(i+1, bot, before, before, false)
						}
					}
					fmt.Fprintf(w, "[%s]", strings.Join(prs, ","))
				case "/repos/o/r/issues/42/timeline", "/repos/o/r/issues/43/timeline":
					fmt.Fprintf(w, `[{"event":"head_ref_force_pushed","actor":{"login":"someone"},"created_at":%q},{"event":"head_ref_force_pushed","actor":{"login":%q},"created_at":%q},{"event":"merged","actor":{"login":"someone"},"created_at":%q}]`, during, bot, during, after)
				case "/repos/o/r/issues/46/timeline":
					fmt.Fprintf(w, `[{"event":"committed","author":{"name":%q},"committer":{"date":%q}}]`, bot, during)
				case "/repos/o/r/issues/47/timeline", "/repos/o/r/issues/1/timeline":
					fmt.Fprintf(w, `[{"event":"head_ref_force_pushed","actor":{"login":%q},"created_at":%q},{"event":"head_ref_force_pushed","actor":{"login":"someone"},"created_at":%q},{"event":"committed","author":{"name":"someone"},"committer":{"date":%q}}]`, bot, before, during, during)
				default:
					t.Errorf("unexpected request: %s", r.URL)
					w.WriteHeader(404)
				}
			}))
			defer server.Close()
			d := Dashboard{github: server.Client(), githubURL: server.URL, githubToken: "secret"}
			update, err := d.dependencyUpdate(context.Background(), "o/r")
			if (err != nil) != tc.fail || update.Outcome != tc.outcome {
				t.Fatalf("got %+v, %v", update, err)
			}
			if tc.runStatus != "" && (update.Run.Status != tc.runStatus || (tc.runURL != "" && update.Run.URL != tc.runURL) || (tc.runUpdated != "" && update.Run.UpdatedAt != tc.runUpdated)) {
				t.Fatalf("wrong batch run: %+v", update.Run)
			}
			if tc.activityURL == "" && update.ActivityRun != nil || tc.activityURL != "" && (update.ActivityRun == nil || update.ActivityRun.URL != tc.activityURL) {
				t.Fatalf("wrong activity run: %+v", update.ActivityRun)
			}
			if pullPages > 1 {
				t.Fatalf("paged past PRs older than the run: %d", pullPages)
			}
			if len(update.MRs) != len(tc.want) {
				t.Fatalf("wrong PRs: %+v", update.MRs)
			}
			for i, number := range tc.want {
				if update.MRs[i].Number != number || update.MRs[i].URL != fmt.Sprintf("https://github.com/o/r/pull/%d", number) {
					t.Fatalf("wrong PRs: %+v", update.MRs)
				}
			}
			if len(tc.want) > 0 && update.MRs[0].State != "merged" {
				t.Fatalf("merged state lost: %+v", update.MRs)
			}
			if !tc.noRun && !tc.noWorkflow && tc.failPath != "/repos/o/r/actions/workflows/12/runs" && update.Run == nil {
				t.Fatal("run data lost")
			}
		})
	}
}

func TestDependencyFailurePreservesRepositorySignals(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/search/issues":
			fmt.Fprint(w, `{"total_count":3}`)
		case "/repos/o/r/pulls":
			fmt.Fprint(w, `[]`)
		case "/repos/o/r/actions/runs":
			fmt.Fprint(w, `{"workflow_runs":[]}`)
		case "/repos/o/r/actions/workflows":
			w.WriteHeader(http.StatusForbidden)
		case "/repos/o/r/git/trees/HEAD":
			fmt.Fprint(w, `{"tree":[],"truncated":false}`)
		default:
			t.Errorf("unexpected request: %s", r.URL)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	d := Dashboard{config: Config{Apps: []App{{Repository: "o/r"}}}, github: server.Client(), githubURL: server.URL, githubToken: "secret"}
	d.collect(context.Background())
	r := d.snapshot.Apps[0]
	if r.RepositoryData == nil || r.RepositoryData.Issues != 3 || r.RepositoryData.DependencyUpdate.Error == "" {
		t.Fatalf("dependency error hid repository signals: %+v", r)
	}
	found := false
	for _, err := range r.Errors {
		found = found || strings.HasPrefix(err, "Dependency updates:")
	}
	if !found {
		t.Fatal("dependency failure missing from application errors")
	}
	data, err := json.Marshal(d.snapshot)
	if err != nil || strings.Contains(string(data), "secret") {
		t.Fatal("snapshot must not contain credentials")
	}
}
