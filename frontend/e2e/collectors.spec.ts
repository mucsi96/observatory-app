import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  test,
  expect,
  defaultGitHub,
  deployment,
  descriptor,
  type Handler,
  type UpstreamRequest,
} from './fixtures/observatory';

const before = '2026-09-24T10:00:00Z';
const during = '2026-10-01T10:05:00Z';
const after = '2026-10-01T12:00:00Z';
const pr = (
  number: number,
  created_at: string,
  updated_at = created_at,
  extra: Record<string, unknown> = {},
) => ({
  number,
  title: 'Update dependencies',
  state: 'closed',
  merged_at: '2026-10-01T11:00:00Z',
  html_url: `https://github.com/o/r/pull/${number}`,
  created_at,
  updated_at,
  user: { login: 'dependabot[bot]' },
  ...extra,
});
const created = pr(42, during);
const updated = pr(42, before, during);

for (const sameRun of [true, false]) {
  test(`deployment failure survives a ${sameRun ? 'same-run retry' : 'new delivery run'} until success`, async ({
    observatory,
    page,
  }) => {
    let status = 'queued';
    const failure = {
      id: 10,
      name: 'deploy',
      status: 'completed',
      conclusion: 'failure',
      html_url: 'https://github.com/o/r/actions/runs/1/job/10',
      completed_at: '2026-11-21T08:00:00Z',
    };
    const run = (id: number, runStatus: string) => ({
      id,
      path: '.github/workflows/pipeline.yml',
      event: 'push',
      status: runStatus,
      html_url: `https://github.com/o/r/actions/runs/${id}`,
      updated_at: '2026-11-21T09:00:00Z',
    });
    const app = await observatory({
      github: (event) => {
        if (event.path === '/repos/o/r/actions/runs')
          return {
            json: {
              workflow_runs: sameRun ? [run(1, status)] : [run(2, status), run(1, 'completed')],
            },
          };
        if (event.path.endsWith('/jobs')) {
          expect(event.query.get('filter')).toBe('all');
          const retry = {
            id: 20,
            name: 'deploy',
            status,
            conclusion: status === 'completed' ? 'success' : null,
            html_url: 'https://github.com/o/r/actions/runs/2/job/20',
          };
          return {
            json: {
              jobs: sameRun
                ? [retry, failure]
                : event.path.includes('/runs/2/')
                  ? [retry]
                  : [failure],
            },
          };
        }
        return defaultGitHub(event);
      },
    });
    await page.goto(app.url);
    const alert = page.getByRole('alert', { name: 'Deployment failures' });
    await expect(alert).toBeVisible();
    await expect(alert.getByRole('link', { name: 'View deployment' })).toHaveAttribute(
      'href',
      failure.html_url,
    );
    for (const next of ['in_progress', 'completed']) {
      status = next;
      const refreshed = page.waitForResponse((response) =>
        response.url().endsWith('/api/apps/refresh'),
      );
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      const snapshot = await (await refreshed).json();
      const repo = snapshot.apps[0].repositoryData;
      expect(repo.deployment.status).toBe(next === 'completed' ? 'success' : 'failure');
      if (next === 'completed') {
        expect(repo.activeDeployment).toBeNull();
        await expect(alert).toBeHidden();
      } else {
        expect(repo.deployment.updatedAt).toBe(failure.completed_at);
        expect(repo.activeDeployment.status).toBe('in_progress');
        await expect(alert).toContainText('Another deployment pipeline is in progress');
      }
    }
  });
}

test('Go server exposes configuration help and rejects invalid runtime settings before serving', () => {
  const binary = fileURLToPath(new URL('../../bin/observatory', import.meta.url));
  const cwd = fileURLToPath(new URL('../../', import.meta.url));
  const help = spawnSync(binary, ['--help'], { cwd, encoding: 'utf8' });
  expect(help.status).toBe(0);
  expect(help.stdout).toContain('CONFIG_FILE');
  expect(help.stdout).toContain('OIDC_ISSUER');
  for (const [overrides, message] of [
    [{ OIDC_ISSUER: '' }, 'OIDC_ISSUER is required'],
    [{ API_CLIENT_ID: '' }, 'API_CLIENT_ID is required'],
    [{ GITHUB_API_URL: 'http://github.example' }, 'upstream endpoints must use HTTPS'],
    [{ LISTEN_ADDR: 'missing-port' }, 'LISTEN_ADDR must contain a host and port'],
  ] as const) {
    const result = spawnSync(binary, [], {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      env: {
        ...process.env,
        OIDC_ISSUER: 'https://issuer.example',
        API_CLIENT_ID: 'test-api',
        ...overrides,
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain(message);
  }
});

test('Go production lifecycle serves readiness during collection and cancels on SIGTERM', async ({
  observatory,
  request,
}) => {
  const app = await observatory({
    environment: 'production',
    githubTokenFile: 'mounted-github-token',
    github: () => new Promise(() => {}),
  });
  const health = await request.get(`${app.url}/healthz`);
  expect(health.status()).toBe(200);
  expect(await health.text()).toBe('ok');
  const pending = await request.get(`${app.url}/api/apps`);
  expect(pending.status()).toBe(503);
  expect(await pending.json()).toEqual({ error: 'Initial collection in progress' });
  expect(pending.headers()['cache-control']).toBe('no-store');
  expect(pending.headers()['x-content-type-options']).toBe('nosniff');
  expect(pending.headers()['referrer-policy']).toBe('no-referrer');
  expect(pending.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(pending.headers().etag).toBeUndefined();
  await expect.poll(() => app.requests.github.length).toBeGreaterThan(0);
  expect(
    app.requests.github.every((event) => event.authorization === 'Bearer mounted-github-token'),
  ).toBe(true);
  // Stop while HTTPS upstream calls are pending, rather than waiting for the
  // 50-second collection deadline or leaving the collector detached.
  const exit = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    app.process.once('exit', (code, signal) => resolve({ code, signal }));
  });
  app.process.kill('SIGTERM');
  await expect.poll(() => app.process.exitCode, { timeout: 5000 }).toBe(0);
  await expect(exit).resolves.toEqual({ code: 0, signal: null });
});

test('issue dialog submits through the real authenticated API with server-side credentials', async ({
  observatory,
  page,
  request,
}) => {
  let status = 403;
  let release: (() => void) | undefined;
  const app = await observatory({
    github: async (event) => {
      if (event.method === 'POST') {
        expect(event.path).toBe('/repos/o/r/issues');
        expect(event.authorization).toBe('Bearer github-private-token');
        expect(JSON.parse(event.body!)).toEqual({
          title: 'Fix app',
          body: 'Description\n**Markdown**',
        });
        if (status === 201)
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        return {
          status,
          json:
            status === 201
              ? { number: 42 }
              : { message: 'secret github-private-token upstream details' },
        };
      }
      return defaultGitHub(event);
    },
  });
  await app.snapshot();
  await page.goto(app.url);
  await page.getByRole('button', { name: 'Add issue', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Title' }).fill('  Fix app  ');
  await dialog.getByRole('textbox', { name: 'Description' }).fill('Description\n**Markdown**');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('GitHub denied issue creation');
  await expect(page.locator('body')).not.toContainText('github-private-token');
  status = 201;
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Adding…' })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await expect.poll(() => Boolean(release)).toBe(true);
  release!();
  await expect(dialog.getByRole('status')).toContainText('Issue #42 created');
  await expect(dialog.getByRole('link', { name: 'View issue #42 ↗' })).toHaveAttribute(
    'href',
    'https://github.com/o/r/issues/42',
  );
  expect(app.requests.github.filter((event) => event.method === 'POST')).toHaveLength(2);
  const headers = { 'X-Observatory-Request': 'create-issue' };
  for (const data of [
    { repository: 'other/repo', title: 'Fix app', description: '' },
    { repository: 'o/r', title: '  ', description: '' },
    { repository: 'o/r', title: 'x'.repeat(257), description: '' },
    { repository: 'o/r', title: 'Fix app', description: 'x'.repeat(65537) },
  ]) {
    expect((await request.post(`${app.url}/api/issues`, { headers, data })).status()).toBe(400);
  }
  expect(
    (
      await request.post(`${app.url}/api/issues`, {
        headers,
        data: { repository: 'o/r', title: 'Fix app', description: 'x'.repeat(140000) },
      })
    ).status(),
  ).toBe(413);
  expect(app.requests.github.filter((event) => event.method === 'POST')).toHaveLength(2);
});

test('issue submission sanitizes failures, never follows redirects or retries, and reports missing configuration', async ({
  observatory,
  request,
}) => {
  let upstreamStatus = 422;
  const app = await observatory({
    github: (event) =>
      event.method === 'POST'
        ? {
            status: upstreamStatus,
            headers: { Location: `${event.logsUrl}/capture` },
            json: { message: 'private-upstream-details' },
          }
        : defaultGitHub(event),
  });
  const options = {
    headers: { 'X-Observatory-Request': 'create-issue' },
    data: { repository: 'o/r', title: 'Title', description: '' },
  };
  for (const [upstream, expected, message] of [
    [422, 422, 'GitHub rejected'],
    [429, 429, 'rate limit'],
    [500, 502, 'Could not confirm'],
    [302, 502, 'Could not confirm'],
  ] as const) {
    upstreamStatus = upstream;
    const response = await request.post(`${app.url}/api/issues`, options);
    expect(response.status()).toBe(expected);
    expect(await response.text()).toContain(message);
    expect(await response.text()).not.toContain('private-upstream-details');
  }
  expect(app.requests.github.filter((event) => event.method === 'POST')).toHaveLength(4);
  expect(app.requests.logs).toHaveLength(0);
  const unconfigured = await observatory({ githubToken: '' });
  const response = await request.post(`${unconfigured.url}/api/issues`, options);
  expect(response.status()).toBe(503);
  expect(await response.text()).toContain('Issue creation is not configured');
  expect(unconfigured.requests.github).toHaveLength(0);
});

for (const status of ['in_progress', 'queued', 'waiting', 'completed']) {
  test(`delivery pipeline ${status} is visible before the deploy job exists`, async ({
    observatory,
    page,
  }) => {
    const workflow = 'deploy.production.yml';
    const app = await observatory({
      apps: [{ ...descriptor(), deploymentWorkflow: workflow }],
      github: (event) => {
        if (event.path === '/repos/o/r/actions/runs') {
          expect(event.query.get('branch')).toBe('main');
          return {
            json: {
              workflow_runs: [
                {
                  id: 4,
                  path: '.github/workflows/pages.yml',
                  status: 'in_progress',
                  event: 'push',
                },
                {
                  id: 3,
                  path: `.github/workflows/${workflow}`,
                  status: 'in_progress',
                  event: 'pull_request',
                },
                {
                  id: 2,
                  path: `.github/workflows/${workflow}`,
                  status,
                  event: 'push',
                  html_url: 'https://github.com/o/r/actions/runs/2',
                  updated_at: '2026-10-01T11:00:00Z',
                },
                {
                  id: 1,
                  path: `.github/workflows/${workflow}`,
                  status: 'completed',
                  event: 'push',
                  updated_at: '2026-10-01T10:00:00Z',
                },
              ],
            },
          };
        }
        if (event.path === '/repos/o/r/actions/runs/2/jobs') {
          return {
            json: {
              jobs: [
                {
                  name: 'build-server-image',
                  status,
                  html_url: 'https://github.com/o/r/actions/runs/2/job/20',
                },
              ],
            },
          };
        }
        if (event.path === '/repos/o/r/actions/runs/1/jobs') {
          return {
            json: {
              jobs: [
                {
                  name: 'deploy',
                  status: 'completed',
                  conclusion: 'success',
                  html_url: 'https://github.com/o/r/actions/runs/1/job/10',
                },
              ],
            },
          };
        }
        return defaultGitHub(event);
      },
    });
    const signal = (await app.snapshot()).apps[0];
    expect(signal.health).toBe('healthy');
    expect(signal.repositoryData?.deployment?.status).toBe('success');
    expect(app.requests.github.some((event) => /\/runs\/(3|4)\/jobs$/.test(event.path))).toBe(
      false,
    );
    await page.goto(app.url);
    const row = page
      .getByRole('row')
      .filter({ has: page.getByRole('button', { name: 'app', exact: true }) });
    await expect(row.getByRole('link', { name: 'success', exact: true })).toHaveAttribute(
      'href',
      'https://github.com/o/r/actions/runs/1/job/10',
    );
    if (status === 'completed') {
      expect(signal.repositoryData?.activeDeployment).toBeNull();
      await expect(row.getByRole('link', { name: /Deployment pipeline/ })).toHaveCount(0);
    } else {
      expect(signal.repositoryData?.activeDeployment?.status).toBe(status);
      await expect(
        row.getByRole('link', {
          name: `Deployment pipeline ${status === 'in_progress' ? 'running' : status}`,
        }),
      ).toHaveAttribute('href', 'https://github.com/o/r/actions/runs/2');
      await expect(row.getByText('healthy', { exact: true })).toBeVisible();
    }
  });
}

test('repository-only entries collect GitHub signals without Kubernetes and expand independently', async ({
  observatory,
  page,
}) => {
  const app = await observatory({
    apps: ['p07', 'k8s-modules'].map((name) => ({
      name,
      repository: `mucsi96/${name}`,
      url: `https://github.com/mucsi96/${name}`,
    })),
  });
  const snapshot = await app.snapshot();
  expect(snapshot.apps).toHaveLength(2);
  for (const signal of snapshot.apps) {
    expect(signal.health).toBe('not applicable');
    expect(signal.workloads).toEqual([]);
    expect(signal.errors).toEqual([]);
    expect(signal.repositoryData?.issues).toBe(3);
    expect(signal.repositoryData?.openMRs).toBe(0);
  }
  expect(app.requests.kubernetes).toEqual([]);
  for (const repo of ['p07', 'k8s-modules']) {
    expect(app.requests.github.some((event) => event.path === `/repos/mucsi96/${repo}/pulls`)).toBe(
      true,
    );
  }
  await page.goto(app.url);
  await expect(page.getByRole('article', { name: 'Healthy', exact: true })).toContainText(
    'no Kubernetes workloads tracked',
  );
  await page.getByRole('button', { name: 'p07', exact: true }).click();
  await expect(page.getByRole('region', { name: 'p07 workloads' })).toContainText(
    'Repository only',
  );
  await expect(page.getByRole('region', { name: 'k8s-modules workloads' })).toHaveCount(0);
  await page.getByRole('button', { name: 'k8s-modules', exact: true }).click();
  await expect(page.getByRole('region', { name: 'k8s-modules workloads' })).toContainText(
    'Repository only',
  );
  await expect(page.getByRole('link', { name: 'Open application ↗' })).toHaveCount(0);
  await page.getByRole('combobox', { name: 'Filter applications' }).selectOption('attention');
  await expect(page.getByRole('button', { name: 'p07', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'k8s-modules', exact: true })).toHaveCount(0);
});

test('repository-only GitHub failures remain visible and need attention', async ({
  observatory,
  page,
}) => {
  const app = await observatory({
    apps: [{ name: 'p07', repository: 'mucsi96/p07', url: 'https://github.com/mucsi96/p07' }],
    github: (event) => (event.path.endsWith('/pulls') ? { status: 403 } : defaultGitHub(event)),
  });
  const snapshot = await app.snapshot();
  expect(snapshot.apps[0].health).toBe('not applicable');
  expect(snapshot.apps[0].errors.some((error) => error.startsWith('GitHub:'))).toBe(true);
  expect(app.requests.kubernetes).toEqual([]);
  await page.goto(app.url);
  await page.getByRole('combobox', { name: 'Filter applications' }).selectOption('attention');
  await expect(page.getByRole('button', { name: 'p07', exact: true })).toBeVisible();
});
function dependencyHandler(
  options: {
    prs?: ReturnType<typeof pr>[];
    status?: string;
    pullStatus?: number;
    noWorkflow?: boolean;
    noRun?: boolean;
    runs?: Record<string, unknown>[];
  } = {},
): Handler {
  return (request) => {
    if (request.path === '/repos/o/r/actions/workflows') {
      return {
        json: {
          workflows: options.noWorkflow
            ? []
            : [
                {
                  id: 12,
                  name: 'Dependabot Updates',
                  path: 'dynamic/dependabot/dependabot-updates',
                },
              ],
        },
      };
    }
    if (request.path === '/repos/o/r/actions/workflows/12/runs') {
      return {
        json: {
          workflow_runs: options.noRun
            ? []
            : options.runs
              ? options.runs
              : [
                  {
                    id: 7,
                    status: options.status ?? 'completed',
                    conclusion: 'success',
                    html_url: 'https://github.com/o/r/actions/runs/7',
                    created_at: '2026-10-01T10:00:00Z',
                    run_started_at: '2026-10-01T10:00:00Z',
                    updated_at: '2026-10-01T10:10:00Z',
                  },
                ],
        },
      };
    }
    if (request.path === '/repos/o/r/pulls' && request.query.get('state') === 'all') {
      if (options.pullStatus) return { status: options.pullStatus };
      return { json: [...(options.prs ?? []), pr(1, before)] };
    }
    const timeline = request.path.match(/^\/repos\/o\/r\/issues\/(\d+)\/timeline$/);
    if (timeline) {
      const found = (options.prs ?? []).find((item) => item.number === Number(timeline[1]));
      const pushedAt =
        (found as { pushed_at?: string } | undefined)?.pushed_at ?? found?.updated_at;
      return {
        json: pushedAt
          ? [
              {
                event: 'head_ref_force_pushed',
                actor: { login: 'dependabot[bot]' },
                created_at: pushedAt,
              },
            ]
          : [],
      };
    }
    return defaultGitHub(request);
  };
}

test('real collectors preserve rollout readiness, versions, partial failures, API headers and dashboard details', async ({
  observatory,
  page,
  request,
}) => {
  const deployments = {
    healthy: [deployment()],
    old: [deployment({ observed: 1 })],
    surge: [deployment({ replicas: 2, ready: 2 })],
    failed: [deployment({ conditions: [{ type: 'Progressing', status: 'False' }] })],
    scaled: [deployment({ desired: 0, replicas: 0, ready: 0, updated: 0 })],
    empty: [],
    mixed: [
      deployment(),
      deployment({ name: 'worker', conditions: [{ type: 'ReplicaFailure', status: 'True' }] }),
    ],
  };
  const app = await observatory({
    apps: [...Object.keys(deployments), 'broken'].map((namespace) => descriptor(namespace)),
    kubernetes: (event) => {
      const namespace = event.path.split('/')[5];
      return namespace === 'broken'
        ? {
            status: 403,
            json: {
              kind: 'Status',
              apiVersion: 'v1',
              status: 'Failure',
              reason: 'Forbidden',
              message: 'private',
              code: 403,
            },
          }
        : { json: { metadata: {}, items: deployments[namespace as keyof typeof deployments] } };
    },
    github: (event) =>
      event.path.endsWith('/actions/workflows') ? { status: 403 } : defaultGitHub(event),
  });
  const snapshot = await app.snapshot();
  expect(snapshot.apps.map((signal) => signal.health)).toEqual([
    'healthy',
    'degraded',
    'degraded',
    'unhealthy',
    'degraded',
    'not deployed',
    'unhealthy',
    'unknown',
  ]);
  expect(snapshot.apps[0].workloads[0].images).toEqual(['app:prod-12']);
  expect(snapshot.apps[0].repositoryData?.issues).toBe(3);
  expect(snapshot.apps[0].repositoryData?.dependencyUpdate?.error).toContain('HTTP 403');
  expect(snapshot.apps[7].errors).toContain('Kubernetes: upstream HTTP 403');
  expect(
    app.requests.kubernetes.every(
      (event) => event.authorization === 'Bearer kubernetes-private-token',
    ),
  ).toBe(true);
  expect(
    app.requests.github.every((event) => event.authorization === 'Bearer github-private-token'),
  ).toBe(true);
  const response = await request.get(`${app.url}/api/apps`);
  expect(response.headers()['cache-control']).toBe('no-store');
  expect(response.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(response.headers()['x-content-type-options']).toBe('nosniff');
  expect(response.headers()['referrer-policy']).toBe('no-referrer');
  expect(await response.text()).not.toMatch(/private-token|127\.0\.0\.1/);
  await page.goto(app.url);
  await page.getByRole('button', { name: 'healthy', exact: true }).click();
  await expect(page.getByText('app:prod-12', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'broken', exact: true }).click();
  await expect(page.getByText('Kubernetes: upstream HTTP 403', { exact: true })).toBeVisible();
});

test('paginated PRs and checks combine with legacy statuses and only the delivery workflow supplies deployments', async ({
  observatory,
}) => {
  const app = await observatory({
    github: (event) => {
      if (event.path === '/search/issues') {
        return { json: { total_count: 7 } };
      }
      if (event.path === '/repos/o/r/pulls') {
        return {
          json:
            event.query.get('page') === '1'
              ? Array.from({ length: 100 }, (_, index) => ({
                  number: index + 1,
                  title: `Change ${index}`,
                  draft: true,
                  html_url: `https://github.com/o/r/pull/${index + 1}`,
                  head: { sha: 'checked' },
                }))
              : [
                  {
                    number: 101,
                    title: 'Legacy failure',
                    draft: false,
                    html_url: 'https://github.com/o/r/pull/101',
                    head: { sha: 'legacy' },
                  },
                ],
        };
      }
      if (event.path.endsWith('/status'))
        return {
          json: {
            state: event.path.includes('/legacy/') ? 'failure' : 'pending',
            total_count: event.path.includes('/legacy/') ? 1 : 0,
          },
        };
      if (event.path.endsWith('/check-runs'))
        return {
          json: {
            check_runs: event.path.includes('/legacy/')
              ? [{ status: 'in_progress' }]
              : event.query.get('page') === '1'
                ? Array.from({ length: 100 }, () => ({
                    status: 'completed',
                    conclusion: 'success',
                  }))
                : [{ status: 'completed', conclusion: 'failure' }],
          },
        };
      if (event.path === '/repos/o/r/actions/runs')
        return {
          json: {
            workflow_runs: [
              { id: 2, path: '.github/workflows/pages.yml' },
              { id: 1, path: '.github/workflows/pipeline.yml', updated_at: '2026-10-01T10:00:00Z' },
            ],
          },
        };
      if (event.path === '/repos/o/r/actions/runs/1/jobs')
        return {
          json: {
            jobs:
              event.query.get('page') === '1'
                ? Array.from({ length: 100 }, () => ({
                    name: 'test',
                    status: 'completed',
                    conclusion: 'success',
                    html_url: 'https://github.com/o/r/actions/runs/1',
                  }))
                : [
                    {
                      name: 'deploy',
                      status: 'completed',
                      conclusion: 'failure',
                      html_url: 'https://github.com/o/r/actions/runs/1',
                    },
                  ],
          },
        };
      return defaultGitHub(event);
    },
  });
  const repo = (await app.snapshot()).apps[0].repositoryData!;
  expect(repo.issues).toBe(7);
  expect(repo.openMRs).toBe(101);
  expect(repo.mrs).toHaveLength(101);
  expect(repo.mrs.every((pr) => pr.pipeline === 'failed')).toBe(true);
  expect(repo.mrs[0].draft).toBe(true);
  expect(repo.deployment?.status).toBe('failure');
  expect(app.requests.github.find((event) => event.path === '/search/issues')?.query.get('q')).toBe(
    'repo:o/r is:open is:issue',
  );
  expect(app.requests.github.some((event) => event.path.includes('/actions/runs/2/jobs'))).toBe(
    false,
  );
});

for (const workflow of ['deploy.production.yml', 'deploy.production.yaml']) {
  test(`dotted deployment workflow ${workflow} starts and selects its deployment`, async ({
    observatory,
    page,
  }) => {
    const deploymentUrl = 'https://github.com/o/r/actions/runs/1';
    const updatedAt = '2026-10-01T10:00:00Z';
    const app = await observatory({
      apps: [{ ...descriptor(), deploymentWorkflow: workflow }],
      github: (event) => {
        if (event.path === '/repos/o/r/actions/runs') {
          return {
            json: {
              workflow_runs: [
                { id: 3, path: '.github/workflows/pipeline.yml' },
                { id: 2, path: '.github/workflows/pages.yml' },
                { id: 1, path: `.github/workflows/${workflow}`, updated_at: updatedAt },
              ],
            },
          };
        }
        if (event.path === '/repos/o/r/actions/runs/1/jobs') {
          return {
            json: {
              jobs: [
                {
                  name: 'deploy',
                  status: 'completed',
                  conclusion: 'success',
                  html_url: deploymentUrl,
                },
              ],
            },
          };
        }
        return defaultGitHub(event);
      },
    });
    const signal = (await app.snapshot()).apps[0];
    expect(signal.errors).toEqual([]);
    expect(signal.repositoryData?.deployment).toEqual({
      status: 'success',
      url: deploymentUrl,
      updatedAt,
    });
    expect(
      app.requests.github
        .filter((event) => event.path.endsWith('/jobs'))
        .map((event) => event.path),
    ).toEqual(['/repos/o/r/actions/runs/1/jobs']);
    await page.goto(app.url);
    await expect(page.getByRole('link', { name: 'success', exact: true })).toHaveAttribute(
      'href',
      deploymentUrl,
    );
  });
}

for (const [name, state, count, checks, expected] of [
  ['no checks', 'pending', 0, [], 'no checks'],
  ['running', 'success', 1, [{ status: 'in_progress' }], 'running'],
  ['cancelled', 'success', 1, [{ status: 'completed', conclusion: 'cancelled' }], 'failed'],
  ['passing', 'success', 1, [{ status: 'completed', conclusion: 'success' }], 'passed'],
] as const) {
  test(`real PR check state: ${name}`, async ({ observatory }) => {
    const app = await observatory({
      github: (event) => {
        if (event.path.endsWith('/pulls'))
          return {
            json: [
              {
                number: 12,
                title: 'A change',
                html_url: 'https://github.com/o/r/pull/12',
                head: { sha: 'abc' },
              },
            ],
          };
        if (event.path.endsWith('/status')) return { json: { state, total_count: count } };
        if (event.path.endsWith('/check-runs')) return { json: { check_runs: checks } };
        return defaultGitHub(event);
      },
    });
    expect((await app.snapshot()).apps[0].repositoryData?.mrs[0].pipeline).toBe(expected);
  });
}

test('incomplete issue searches are unknown and do not hide Kubernetes health', async ({
  observatory,
}) => {
  const app = await observatory({
    github: (event) =>
      event.path === '/search/issues'
        ? { json: { total_count: 7, incomplete_results: true } }
        : defaultGitHub(event),
  });
  const signal = (await app.snapshot()).apps[0];
  expect(signal.health).toBe('healthy');
  expect(signal.repositoryData).toBeNull();
  expect(signal.errors).toContain('GitHub: GitHub search results incomplete');
});

test('repository manifests supply Angular / Java and React / Rust through the real API and UI', async ({
  observatory,
  page,
}) => {
  const packageSha = 'a'.repeat(40);
  const ignoredSha = 'b'.repeat(40);
  const app = await observatory({
    apps: [descriptor('angular', 'o/angular'), descriptor('react', 'o/react')],
    github: (event) => {
      const angular = event.path.includes('/o/angular/');
      if (event.path.endsWith('/git/trees/HEAD')) {
        return {
          json: {
            truncated: false,
            tree: [
              { path: 'frontend/package.json', type: 'blob', sha: packageSha },
              { path: angular ? 'server/pom.xml' : 'Cargo.toml', type: 'blob' },
              { path: 'frontend/Cargo.toml', type: 'blob' },
              { path: 'docs/server/go.mod', type: 'blob' },
              { path: 'scripts/requirements.txt', type: 'blob' },
              { path: 'tests/fixtures/package.json', type: 'blob', sha: ignoredSha },
              { path: 'examples/server/Gemfile', type: 'blob' },
            ],
          },
        };
      }
      if (event.path.endsWith(`/git/blobs/${packageSha}`)) {
        return { json: { dependencies: angular ? { '@angular/core': '^22' } : { react: '^19' } } };
      }
      return defaultGitHub(event);
    },
  });
  const snapshot = await app.snapshot();
  expect(snapshot.apps.map((signal) => signal.stack)).toEqual([
    { frontend: 'Angular', backend: 'Java' },
    { frontend: 'React', backend: 'Rust' },
  ]);
  expect(snapshot.apps.every((signal) => signal.errors.length === 0)).toBe(true);
  expect(app.requests.github.filter((event) => event.path.includes('/git/blobs/'))).toHaveLength(2);
  expect(
    app.requests.github
      .filter((event) => event.path.includes('/git/blobs/'))
      .every((event) => event.accept === 'application/vnd.github.raw+json'),
  ).toBe(true);
  expect(
    app.requests.github
      .filter((event) => event.path.endsWith('/git/trees/HEAD'))
      .every((event) => event.query.get('recursive') === '1'),
  ).toBe(true);
  await page.goto(app.url);
  await expect(page.getByText('Angular / Java', { exact: true })).toBeVisible();
  await expect(page.getByText('React / Rust', { exact: true })).toBeVisible();
});

test('inventory stack overrides work without a repository and preserve partial automatic detection', async ({
  observatory,
}) => {
  const app = await observatory({
    apps: [
      { ...descriptor('manual', ''), stack: { frontend: 'Angular', backend: 'Java' } },
      { ...descriptor('override', 'o/override'), stack: { frontend: 'React', backend: 'Rust' } },
      { ...descriptor('partial', 'o/partial'), stack: { frontend: 'Vue' } },
    ],
    github: (event) =>
      event.path.endsWith('/git/trees/HEAD')
        ? { json: { truncated: false, tree: [{ path: 'server/go.mod', type: 'blob' }] } }
        : defaultGitHub(event),
  });
  const snapshot = await app.snapshot();
  expect(snapshot.apps.map((signal) => signal.stack)).toEqual([
    { frontend: 'Angular', backend: 'Java' },
    { frontend: 'React', backend: 'Rust' },
    { frontend: 'Vue', backend: 'Go' },
  ]);
  expect(snapshot.apps.every((signal) => signal.errors.length === 0)).toBe(true);
  expect(app.requests.github.filter((event) => event.path.includes('/git/'))).toHaveLength(1);
  expect(app.requests.github.some((event) => event.path.includes('/repos/o/manual/'))).toBe(false);
});

test('manifest caching spans collection cycles, picks up changed blobs, and retries failed reads', async ({
  observatory,
  request,
}) => {
  const reactSha = 'a'.repeat(40);
  const backendSha = 'b'.repeat(40);
  const angularSha = 'c'.repeat(40);
  const retrySha = 'd'.repeat(40);
  let changed = false;
  const app = await observatory({
    apps: [
      descriptor('cached', 'o/cached'),
      descriptor('retry', 'o/retry'),
      descriptor('shared', 'o/cached'),
    ],
    github: (event) => {
      if (event.path.endsWith('/git/trees/HEAD')) {
        return {
          json: {
            truncated: false,
            tree: event.path.includes('/o/retry/')
              ? [{ path: 'frontend/package.json', type: 'blob', sha: retrySha }]
              : [
                  {
                    path: 'frontend/package.json',
                    type: 'blob',
                    sha: changed ? angularSha : reactSha,
                  },
                  { path: 'backend/package.json', type: 'blob', sha: backendSha },
                  { path: 'backend/worker/package.json', type: 'blob', sha: backendSha },
                ],
          },
        };
      }
      if (event.path.endsWith(`/git/blobs/${reactSha}`))
        return { json: { dependencies: { react: '^19' } } };
      if (event.path.endsWith(`/git/blobs/${backendSha}`))
        return { json: { dependencies: { express: '^5' } } };
      if (event.path.endsWith(`/git/blobs/${angularSha}`))
        return { json: { dependencies: { '@angular/core': '^22' } } };
      if (event.path.endsWith(`/git/blobs/${retrySha}`))
        return changed ? { json: { dependencies: { vue: '^3' } } } : { status: 403 };
      return defaultGitHub(event);
    },
  });
  const first = await app.snapshot();
  expect(first.apps[0].stack).toEqual({ frontend: 'React', backend: 'Node.js' });
  expect(first.apps[1].errors).toEqual(['Technology stack: upstream HTTP 403']);
  changed = true;
  await expect
    .poll(async () => (await request.get(`${app.url}/api/apps`)).json(), {
      timeout: 75_000,
      intervals: [1000],
    })
    .toMatchObject({
      apps: [
        { stack: { frontend: 'Angular', backend: 'Node.js' }, errors: [] },
        { stack: { frontend: 'Vue', backend: null }, errors: [] },
        { stack: { frontend: 'Angular', backend: 'Node.js' }, errors: [] },
      ],
    });
  const blobCalls = (sha: string) =>
    app.requests.github.filter((event) => event.path.endsWith(`/git/blobs/${sha}`)).length;
  expect(blobCalls(reactSha)).toBe(1);
  expect(blobCalls(backendSha)).toBe(1);
  expect(blobCalls(angularSha)).toBe(1);
  expect(blobCalls(retrySha)).toBe(2);
});

test('stack collection errors keep detected components, health, and dependency signals visible', async ({
  observatory,
  page,
}) => {
  const handler = dependencyHandler({ prs: [created] });
  const packageSha = 'a'.repeat(40);
  let release!: () => void;
  const dependencyCollected = new Promise<void>((resolve) => {
    release = resolve;
  });
  const app = await observatory({
    github: async (event) => {
      if (event.path.endsWith('/git/trees/HEAD'))
        return {
          json: {
            truncated: false,
            tree: [
              { path: 'Cargo.toml', type: 'blob' },
              { path: 'frontend/package.json', type: 'blob', sha: packageSha },
            ],
          },
        };
      if (event.path.endsWith(`/git/blobs/${packageSha}`)) {
        // Dependency collection must progress while stack collection is waiting.
        await dependencyCollected;
        return { status: 403 };
      }
      if (event.path === '/repos/o/r/pulls' && event.query.get('state') === 'all') release();
      return handler(event);
    },
  });
  const signal = (await app.snapshot()).apps[0];
  expect(signal.stack).toEqual({ frontend: null, backend: 'Rust' });
  expect(signal.health).toBe('healthy');
  expect(signal.repositoryData?.issues).toBe(3);
  expect(signal.repositoryData?.dependencyUpdate?.outcome).toBe('PR created');
  expect(signal.errors).toEqual(['Technology stack: upstream HTTP 403']);
  await page.goto(app.url);
  await expect(page.getByText('Unknown / Rust', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'app', exact: true }).click();
  await expect(
    page.getByText('Technology stack: upstream HTTP 403', { exact: true }),
  ).toBeVisible();
});

for (const [name, tree, blob, expected] of [
  [
    'truncated trees',
    { truncated: true, tree: [{ path: 'Cargo.toml', type: 'blob' }] },
    {},
    'GitHub repository tree incomplete',
  ],
  [
    'too many manifests',
    {
      truncated: false,
      tree: Array.from({ length: 13 }, (_, index) => ({
        path: `packages/app-${index}/package.json`,
        type: 'blob',
        sha: 'a'.repeat(40),
      })),
    },
    {},
    'too many package manifests',
  ],
  [
    'oversized manifests',
    { truncated: false, tree: [{ path: 'package.json', type: 'blob', sha: 'a'.repeat(40) }] },
    { body: 'x'.repeat(256 * 1024 + 1) },
    'upstream response too large',
  ],
  [
    'invalid manifests',
    { truncated: false, tree: [{ path: 'package.json', type: 'blob', sha: 'a'.repeat(40) }] },
    { body: '{invalid json' },
    'upstream response invalid',
  ],
] as const) {
  test(`stack detection reports ${name} without hiding other signals`, async ({ observatory }) => {
    const app = await observatory({
      github: (event) =>
        event.path.endsWith('/git/trees/HEAD')
          ? { json: tree }
          : event.path.includes('/git/blobs/')
            ? blob
            : defaultGitHub(event),
    });
    const signal = (await app.snapshot()).apps[0];
    expect(signal.stack).toEqual({ frontend: null, backend: null });
    expect(signal.health).toBe('healthy');
    expect(signal.repositoryData?.issues).toBe(3);
    expect(signal.errors.join()).toContain(expected);
  });
}

test('all Kubernetes deployment pages contribute to health and image signals', async ({
  observatory,
}) => {
  const app = await observatory({
    kubernetes: (event) =>
      event.query.has('continue')
        ? {
            json: {
              metadata: {},
              items: [
                deployment({
                  name: 'worker',
                  conditions: [{ type: 'ReplicaFailure', status: 'True' }],
                }),
              ],
            },
          }
        : { json: { metadata: { continue: 'next-page' }, items: [deployment()] } },
  });
  const signal = (await app.snapshot()).apps[0];
  expect(signal.health).toBe('unhealthy');
  expect(signal.workloads.map((workload) => workload.name)).toEqual(['server', 'worker']);
  expect(app.requests.kubernetes[1].query.get('continue')).toBe('next-page');
});

test('invalid application descriptors are rejected at process startup', async ({ observatory }) => {
  for (const apps of [
    [{ ...descriptor(), url: 'javascript:alert(1)' }],
    [{ ...descriptor(), url: 'https://secret@example.com' }],
    [{ ...descriptor(), namespace: '../app' }],
    [{ ...descriptor(), repository: '../o/r' }],
    [{ ...descriptor(), deploymentWorkflow: '../pipeline.yml' }],
    [{ ...descriptor(), deploymentWorkflow: 'nested/deploy.production.yml' }],
    [{ ...descriptor(), deploymentWorkflow: '..\\deploy.production.yml' }],
    [{ ...descriptor(), stack: { frontend: ' ' } }],
    [{ ...descriptor(), stack: { backend: 'x'.repeat(121) } }],
    [descriptor(), descriptor()],
    [{ ...descriptor(), namespace: '', repository: '' }],
    [
      { ...descriptor(), namespace: '' },
      { ...descriptor(), namespace: '' },
    ],
  ]) {
    await expect(observatory({ apps })).rejects.toThrow('invalid app configuration');
  }
});

test('initial collection returns 503, polling reads cache, and refresh collects upstream signals', async ({
  observatory,
  request,
  page,
}) => {
  let release!: () => void;
  let waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const app = await observatory({
    github: async (event) => {
      await waiting;
      return defaultGitHub(event);
    },
  });
  const initial = await request.get(`${app.url}/api/apps`);
  expect(initial.status()).toBe(503);
  expect(initial.headers()['content-type']).toContain('application/json');
  release();
  const before = await app.snapshot();
  const calls = app.requests.github.length + app.requests.kubernetes.length;
  await request.get(`${app.url}/api/apps`);
  expect(app.requests.github.length + app.requests.kubernetes.length).toBe(calls);
  const forbidden = await request.post(`${app.url}/api/apps/refresh`);
  expect(forbidden.status()).toBe(403);
  const crossOrigin = await request.post(`${app.url}/api/apps/refresh`, {
    headers: { 'X-Observatory-Request': 'refresh', 'Sec-Fetch-Site': 'same-site' },
  });
  expect(crossOrigin.status()).toBe(403);
  expect(app.requests.github.length + app.requests.kubernetes.length).toBe(calls);
  waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.goto(app.url);
  await page.getByRole('button', { name: 'app', exact: true }).waitFor();
  const refreshed = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/apps/refresh') && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.getByRole('button', { name: 'Refreshing…', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'app', exact: true })).toBeVisible();
  await expect
    .poll(() => app.requests.github.length + app.requests.kubernetes.length)
    .toBeGreaterThan(calls);
  release();
  const response = await refreshed;
  expect(response.status()).toBe(200);
  expect((await response.json()).updatedAt).not.toBe(before.updatedAt);
  await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled();
  expect(app.requests.github.length + app.requests.kubernetes.length).toBeGreaterThan(calls);
});

test('paginated workflow discovery uses the latest Dependabot run and attributes PRs from its window', async ({
  observatory,
}) => {
  const handler = dependencyHandler({
    prs: [
      pr(44, after),
      created,
      pr(43, before, during, { state: 'open', merged_at: null }),
      pr(45, during, during, { user: { login: 'someone' } }),
    ],
  });
  const app = await observatory({
    github: (event) => {
      if (event.path === '/repos/o/r/actions/workflows' && event.query.get('page') === '1')
        return {
          json: {
            workflows: Array.from({ length: 100 }, () => ({
              id: 1,
              path: '.github/workflows/pipeline.yml',
            })),
          },
        };
      return handler(event);
    },
  });
  const update = (await app.snapshot()).apps[0].repositoryData?.dependencyUpdate;
  expect(update?.run?.status).toBe('success');
  expect(update?.outcome).toBe('PRs created and updated');
  expect(update?.error).toBeUndefined();
  expect(update?.mrs).toEqual([
    {
      number: 42,
      title: 'Update dependencies',
      state: 'merged',
      url: 'https://github.com/o/r/pull/42',
    },
    {
      number: 43,
      title: 'Update dependencies',
      state: 'open',
      url: 'https://github.com/o/r/pull/43',
    },
  ]);
  expect(
    app.requests.github
      .find((event) => event.path === '/repos/o/r/actions/workflows/12/runs')
      ?.query.get('per_page'),
  ).toBe('20');
  const pulls = app.requests.github.filter(
    (event) => event.path === '/repos/o/r/pulls' && event.query.get('state') === 'all',
  );
  expect(pulls).toHaveLength(1);
  expect(Object.fromEntries(pulls[0].query)).toMatchObject({
    sort: 'updated',
    direction: 'desc',
    per_page: '100',
  });
  expect(app.requests.github.some((event) => event.path.endsWith('/logs'))).toBe(false);
  expect(app.requests.logs).toHaveLength(0);
  expect(JSON.stringify(update)).not.toMatch(/private-token|127\.0\.0\.1/);
});

for (const [name, prs, expected] of [
  ['created', [created], 'PR created'],
  ['updated existing PR', [updated], 'PR updated'],
  ['updated PR merged after the run', [pr(42, before, after, { pushed_at: during })], 'PR updated'],
  ['created and updated', [created, pr(43, before, during)], 'PRs created and updated'],
  ['other author', [pr(42, during, during, { user: { login: 'someone' } })], 'no PR created'],
  ['activity after the run', [pr(42, after), pr(43, before, after)], 'no PR created'],
  [
    'touched during the run without a push',
    [pr(43, before, during, { pushed_at: before })],
    'no PR created',
  ],
  ['no updates', [], 'no PR created'],
] as const) {
  test(`dependency PR evidence: ${name}`, async ({ observatory }) => {
    const app = await observatory({ github: dependencyHandler({ prs: [...prs] }) });
    const signal = (await app.snapshot()).apps[0];
    const update = signal.repositoryData?.dependencyUpdate;
    expect(signal.repositoryData?.issues).toBe(3);
    expect(update?.outcome).toBe(expected);
    expect(update?.error).toBeUndefined();
    expect(update?.mrs).toHaveLength(expected === 'no PR created' ? 0 : prs.length);
    if (expected === 'PR updated') {
      expect(update?.mrs[0]).toMatchObject({
        number: 42,
        state: 'merged',
        url: 'https://github.com/o/r/pull/42',
      });
    }
  });
}

test('sibling Dependabot runs from one schedule form a single logical update', async ({
  observatory,
}) => {
  const run = (id: number, conclusion: string, started: string, updated_at: string) => ({
    id,
    status: 'completed',
    conclusion,
    display_title: `ecosystem ${id} - Update #${id}`,
    html_url: `https://github.com/o/r/actions/runs/${id}`,
    created_at: started,
    run_started_at: started,
    updated_at,
  });
  const app = await observatory({
    github: dependencyHandler({
      runs: [
        run(9, 'success', '2026-10-01T10:00:20Z', '2026-10-01T10:01:00Z'),
        run(8, 'failure', '2026-10-01T09:58:00Z', '2026-10-01T10:10:00Z'),
        run(6, 'failure', '2026-09-24T10:00:00Z', '2026-09-24T10:10:00Z'),
      ],
      prs: [created],
    }),
  });
  const update = (await app.snapshot()).apps[0].repositoryData?.dependencyUpdate;
  expect(update?.run).toMatchObject({
    status: 'failure',
    url: 'https://github.com/o/r/actions/runs/9',
    updatedAt: '2026-10-01T10:10:00Z',
  });
  expect(update?.outcome).toBe('PR created');
  expect(update?.mrs.map((item) => item.number)).toEqual([42]);
});

test('a follow-up batch after a merge keeps the earlier batch PR activity', async ({
  observatory,
  page,
}) => {
  const run = (id: number, started: string, updated_at: string) => ({
    id,
    status: 'completed',
    conclusion: 'success',
    html_url: `https://github.com/o/r/actions/runs/${id}`,
    created_at: started,
    run_started_at: started,
    updated_at,
  });
  const app = await observatory({
    github: dependencyHandler({
      runs: [
        run(9, '2026-10-01T10:12:27Z', '2026-10-01T10:13:36Z'),
        run(7, '2026-10-01T09:52:59Z', '2026-10-01T09:58:03Z'),
      ],
      // Dependabot opens the PR a second after its run reports completion.
      prs: [pr(42, '2026-10-01T09:58:04Z', '2026-10-01T10:30:51Z')],
    }),
  });
  const update = (await app.snapshot()).apps[0].repositoryData?.dependencyUpdate;
  expect(update?.run?.url).toBe('https://github.com/o/r/actions/runs/9');
  expect(update?.activityRun?.url).toBe('https://github.com/o/r/actions/runs/7');
  expect(update?.outcome).toBe('PR created');
  expect(update?.mrs.map((item) => item.number)).toEqual([42]);
  await page.goto(app.url);
  await expect(page.getByText(/Latest run changed no PR\. Earlier/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'run ↗', exact: true })).toHaveAttribute(
    'href',
    'https://github.com/o/r/actions/runs/7',
  );
  await expect(page.getByText('No PR created or updated by this run')).toHaveCount(0);
  await page.getByRole('combobox', { name: 'Filter applications' }).selectOption('attention');
  await expect(page.getByRole('button', { name: 'app', exact: true })).toHaveCount(0);
});

test('created and updated PRs are both linked in the UI', async ({ observatory, page }) => {
  const app = await observatory({
    github: dependencyHandler({
      prs: [
        pr(43, before, during, { title: 'Existing dependency PR', state: 'open', merged_at: null }),
        created,
      ],
    }),
  });
  const update = (await app.snapshot()).apps[0].repositoryData?.dependencyUpdate;
  expect(update?.outcome).toBe('PRs created and updated');
  expect(update?.mrs.map((pr) => pr.number)).toEqual([42, 43]);
  await page.goto(app.url);
  await expect(page.getByText('PRs created and updated by this run:')).toBeVisible();
  await expect(page.getByRole('link', { name: '#43 Existing dependency PR' })).toHaveAttribute(
    'href',
    'https://github.com/o/r/pull/43',
  );
});

for (const [name, options, outcome, hasRun, hasError] of [
  ['running', { status: 'in_progress' }, 'pending', true, false],
  ['no workflow', { noWorkflow: true }, 'unknown', false, false],
  ['no runs', { noRun: true }, 'unknown', false, false],
  ['PR listing fails', { pullStatus: 502 }, 'unknown', true, true],
] as const) {
  test(`dependency run state: ${name}`, async ({ observatory }) => {
    const app = await observatory({ github: dependencyHandler(options) });
    const signal = (await app.snapshot()).apps[0];
    const update = signal.repositoryData?.dependencyUpdate;
    expect(signal.repositoryData?.issues).toBe(3);
    expect(update?.outcome).toBe(outcome);
    expect(Boolean(update?.run)).toBe(hasRun);
    expect(Boolean(update?.error)).toBe(hasError);
    if (outcome === 'pending')
      expect(
        app.requests.github.some(
          (event) => event.path === '/repos/o/r/pulls' && event.query.get('state') === 'all',
        ),
      ).toBe(false);
  });
}

test('the 50-second collection deadline bounds active and queued apps without losing independent Kubernetes signals', async ({
  observatory,
  request,
}) => {
  const started = Date.now();
  const app = await observatory({
    apps: Array.from({ length: 8 }, (_, index) => descriptor(`app-${index}`)),
    github: async (event) => {
      if (event.path.endsWith('/pulls'))
        return {
          json: Array.from({ length: 100 }, (_, index) => ({
            number: index + 1,
            title: 'Slow checks',
            html_url: `https://github.com/o/r/pull/${index + 1}`,
            head: { sha: 'slow' },
          })),
        };
      if (event.path.endsWith('/status') || event.path.endsWith('/check-runs')) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return {
          json: event.path.endsWith('/status')
            ? { state: 'pending', total_count: 0 }
            : { check_runs: [] },
        };
      }
      return defaultGitHub(event);
    },
  });
  // Concurrent refreshes join the slow initial collection and survive its full deadline.
  const responses = await Promise.all(
    Array.from({ length: 2 }, () =>
      request.post(`${app.url}/api/apps/refresh`, {
        headers: { 'X-Observatory-Request': 'refresh' },
        timeout: 65_000,
      }),
    ),
  );
  const snapshot = await app.snapshot();
  for (const response of responses) {
    expect(response.status()).toBe(200);
    expect((await response.json()).updatedAt).toBe(snapshot.updatedAt);
  }
  expect(Date.now() - started).toBeLessThan(60_000);
  expect(snapshot.apps).toHaveLength(8);
  expect(
    snapshot.apps.every((signal) => signal.errors.includes('GitHub: collection deadline exceeded')),
  ).toBe(true);
  expect(snapshot.apps.slice(0, 4).every((signal) => signal.health === 'healthy')).toBe(true);
  expect(JSON.stringify(snapshot)).not.toContain('private-token');
});
