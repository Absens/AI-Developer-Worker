import { mkdir } from 'node:fs/promises';
import { test, expect, type Browser, type Page } from '@playwright/test';

const roleHeaders = (role: 'viewer' | 'developer' | 'operator') => ({
  'x-task-tracker-user': `${role}-1`,
  'x-task-tracker-role': role,
});

const newRolePage = async (
  browser: Browser,
  role: 'viewer' | 'developer' | 'operator',
): Promise<{ page: Page; close: () => Promise<void> }> => {
  const context = await browser.newContext({ extraHTTPHeaders: roleHeaders(role) });
  const page = await context.newPage();
  return { page, close: () => context.close() };
};

const fillCreateForm = async (page: Page, title: string): Promise<void> => {
  await page.getByTestId('create-title').fill(title);
  await page.getByTestId('create-description').fill(`${title} description.`);
  await page.getByTestId('create-acceptance').fill('Task is visible in the console.');
};

test.describe.serial('task tracker console production flows', () => {
  test('reviews a project goal and promotes generated work through proposal approval', async ({
    browser,
  }) => {
    const operator = await newRolePage(browser, 'operator');
    const page = operator.page;
    const createTaskCalls: string[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (request.method() === 'POST' && url.pathname === '/api/tasks') {
        createTaskCalls.push(request.url());
      }
    });

    await page.goto('/tasks/goals');
    await expect(page.getByTestId('goals-page')).toBeVisible();
    await expect(page.getByTestId('goal-row-pm-goal-low-risk')).toContainText('Stabilize task intake');

    await page.getByTestId('goal-row-pm-goal-low-risk').getByRole('link').click();
    await expect(page).toHaveURL(/\/tasks\/goals\/pm-goal-low-risk/);
    await expect(page.getByTestId('goal-detail-page')).toContainText('Stabilize task intake');
    await expect(page.getByTestId('goal-approve')).toBeVisible();
    await page.getByTestId('goal-approve').click();
    await expect(page.getByTestId('goal-propose-tasks')).toBeVisible();

    await page.getByTestId('goal-propose-tasks').click();
    await expect(page.getByTestId('goal-detail-page')).toContainText('Goal-derived intake guardrails task');
    expect(createTaskCalls).toEqual([]);

    await page.goto('/tasks/proposals');
    await expect(page.getByTestId('proposals-page')).toBeVisible();
    await expect(page.getByTestId('proposal-row-pm-goal-task-pm-goal-low-risk-1')).toBeVisible();
    await expect(page.getByTestId('proposal-project-goals')).toContainText('Stabilize task intake');
    await page.getByTestId('proposals-repository').click();
    await page.getByRole('option', { name: 'developer', exact: true }).click();
    await expect(page).toHaveURL(/repositoryName=developer/);
    const proposalLink = page.getByRole('link', { name: 'Goal-derived intake guardrails task' });
    await proposalLink.click();
    await page.getByTestId('task-back-to-proposals').click();
    await expect(page).toHaveURL(/repositoryName=developer/);
    await expect(proposalLink).toBeFocused();
    await page.getByTestId('proposal-approve-pm-goal-task-pm-goal-low-risk-1').click();
    await expect(page.getByTestId('proposal-reason')).toBeFocused();
    await page.getByTestId('proposal-reason').fill('Goal work is scoped and low risk.');
    await page.getByTestId('proposal-confirm').click();
    await expect(page.getByTestId('proposal-row-pm-goal-task-pm-goal-low-risk-1')).toBeHidden();

    await page.goto('/tasks');
    await expect(page.getByTestId('task-row-pm-goal-task-pm-goal-low-risk-1')).toBeVisible();
    await page.getByTestId('task-row-pm-goal-task-pm-goal-low-risk-1').click();
    await expect(page.getByTestId('task-detail')).toContainText('Goal-derived intake guardrails task');
    await expect(page.getByTestId('task-project-goals')).toContainText('Stabilize task intake');

    await operator.close();
  });

  test('shows approved goals by default with richer goal content', async ({ browser }) => {
    const operator = await newRolePage(browser, 'operator');
    const page = operator.page;

    await page.goto('/tasks/goals');
    await expect(page.getByTestId('goals-page')).toBeVisible();
    await expect(page.getByText('Keep approved goals visible')).toBeVisible();
    await expect(page.getByText('Approved goals are hidden')).toBeVisible();
    await expect(page.getByText('Operators can see approved goals')).toBeVisible();
    await expect(page.getByTestId('goals-filter-summary')).toContainText('Показаны все цели');

    await operator.close();
  });

  test('records a project manager replan without creating tasks directly', async ({ browser }) => {
    const operator = await newRolePage(browser, 'operator');
    const page = operator.page;
    const createTaskCalls: string[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (request.method() === 'POST' && url.pathname === '/api/tasks') {
        createTaskCalls.push(request.url());
      }
    });

    await page.goto('/tasks/goals/pm-goal-low-risk');
    await expect(page.getByTestId('goal-detail-page')).toBeVisible();
    await expect(page.getByTestId('goal-run-replan')).toBeVisible();

    await page.getByTestId('goal-run-replan').click();
    await expect(page.getByTestId('goal-replan-reason')).toBeFocused();
    await page.getByTestId('goal-replan-reason').fill('manual: linked task failed');
    await page.getByTestId('goal-replan-confirm').click();

    await expect(page.getByTestId('goal-detail-page')).toContainText('create_follow_up');
    await expect(page.getByTestId('goal-detail-page')).toContainText('manual: linked task failed');
    await expect(page.getByTestId('goal-detail-page')).toContainText(
      'Mock replan found a smaller follow-up after linked task status changed.',
    );
    expect(createTaskCalls).toEqual([]);

    await operator.close();
  });

  test('operator runs strategy mode and sees a strategy-created goal', async ({ browser }) => {
    const operator = await newRolePage(browser, 'operator');
    const page = operator.page;

    await page.goto('/tasks/goals');
    await expect(page.getByTestId('goals-page')).toBeVisible();
    await expect(page.getByTestId('goals-strategy-summary')).toContainText(
      'Improve validation trust',
    );
    await expect(page.getByTestId('goals-strategy-summary')).toContainText('Связанные цели');
    await expect(page.getByTestId('goals-strategy-summary')).toContainText('Вопросы человеку');
    await expect(page.getByTestId('goals-run-strategy')).toBeDisabled();
    await page.getByTestId('goals-repository').click();
    await page.getByRole('option', { name: 'developer', exact: true }).click();
    await page.getByTestId('goals-strategy-brief').fill('Focus on operator confidence.');
    await page.getByTestId('goals-run-strategy').click();
    await expect(page.getByTestId('goals-strategy-summary')).toContainText(
      'Strategy identified validation trust',
    );
    const strategyGoalRow = page
      .locator('[data-testid^="goal-row-pm-goal-strategy-"]')
      .filter({ hasText: 'Improve validation trust' });
    await expect(strategyGoalRow).toHaveCount(1);
    await expect(strategyGoalRow).toBeVisible();
    await expect(page.getByTestId('goals-created-goals').getByRole('link', { name: 'Improve validation trust' })).toBeVisible();

    await operator.close();
  });

  test('viewer can read strategy output but cannot run strategy mode', async ({ browser }) => {
    const viewer = await newRolePage(browser, 'viewer');
    const page = viewer.page;

    await page.goto('/tasks/goals');
    await expect(page.getByTestId('goals-page')).toBeVisible();
    await expect(page.getByTestId('goals-strategy-summary')).toContainText(
      'Improve validation trust',
    );
    await expect(page.getByTestId('goals-run-strategy')).toHaveCount(0);

    await viewer.close();
  });

  test('runs developer and operator critical workflows', async ({ browser }) => {
    const developer = await newRolePage(browser, 'developer');
    const page = developer.page;

    await page.goto('/tasks');
    await expect(page.getByTestId('queue-page')).toBeVisible();
    await expect(page.getByTestId('task-row-ready-task')).toBeVisible();
    await page.getByTestId('task-row-ready-task').click();
    await expect(page.getByTestId('task-detail')).toContainText('Implement ready queue item');

    await page.getByTestId('preview-context-button').click();
    await expect(page.getByTestId('context-dialog')).toContainText('ID задачи');
    await expect(page.getByTestId('context-dialog')).toContainText('ready-task');
    await page.keyboard.press('Escape');

    await page.getByTestId('nav-create').click();
    await expect(page.getByTestId('create-page')).toBeVisible();
    await fillCreateForm(page, 'Draft task from Playwright');
    await page.getByTestId('create-draft').click();
    await expect(page).toHaveURL(/\/tasks\/created-draft-/);
    await expect(page.getByTestId('task-detail')).toContainText('Draft task from Playwright');
    await page.getByTestId('edit-task-draft').click();
    await page.getByTestId('draft-criteria').fill('The revised task appears in the console.');
    await page.getByTestId('draft-save').click();
    await expect(page.getByTestId('task-detail')).toContainText('The revised task appears in the console.');
    await page.reload();
    await expect(page.getByTestId('task-detail')).toContainText('The revised task appears in the console.');
    await page.getByTestId('command-mark-ready').click();
    await page.getByTestId('command-confirm').click();
    await expect(page.getByTestId('edit-task-draft')).toHaveCount(0);

    await page.getByTestId('nav-create').click();
    await fillCreateForm(page, 'Ready task from Playwright');
    await page.getByTestId('create-ready').click();
    await expect(page).toHaveURL(/\/tasks\/created-ready-/);
    await expect(page.getByTestId('task-detail')).toContainText('Ready task from Playwright');

    await page.goto('/tasks/awaiting-task');
    await expect(page.getByTestId('task-detail')).toContainText('Use v1 or v2?');
    await page.getByTestId('answer-textarea').fill('Use v2.');
    await page.getByTestId('answer-resume-button').click();
    await expect(page.getByTestId('command-reason')).toBeFocused();
    await page.getByTestId('command-reason').fill('Answer supplied.');
    await page.getByTestId('command-confirm').click();
    await expect(page.getByTestId('task-detail')).toContainText('Готова');

    await page.goto('/tasks/mr-task');
    const qaReport = page.getByTestId('qa-scenario-report');
    await qaReport.locator('summary').click();
    await expect(qaReport.locator('p')).toContainText('Расчёт корзины');

    await page.goto('/tasks/acceptance-task');
    await page.getByTestId('command-accept-result').click();
    await page.getByTestId('command-reason').fill('Проверены критерии в тестовом окружении.');
    await page.getByTestId('command-confirm').click();
    await expect(page.getByTestId('task-detail')).toContainText('Завершена');

    await page.goto('/tasks/proposals');
    await expect(page.getByTestId('proposals-page')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Предложения' })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Статус проверки' })).toBeVisible();
    await page.getByTestId('proposal-approve-proposal-approve-task').click();
    await expect(page.getByTestId('proposal-reason')).toBeFocused();
    await page.getByTestId('proposal-reason').fill('Safe documentation task.');
    await page.getByTestId('proposal-confirm').click();
    await expect(page.getByTestId('proposal-row-proposal-approve-task')).toBeHidden();

    await page.getByTestId('proposal-reject-proposal-reject-task').click();
    await page.getByTestId('proposal-reason').fill('Missing migration safety.');
    await page.getByTestId('proposal-confirm').click();
    await expect(page.getByTestId('proposal-row-proposal-reject-task')).toBeHidden();

    await developer.close();

    const operator = await newRolePage(browser, 'operator');
    const opsPage = operator.page;
    await opsPage.goto('/tasks/operations');
    await expect(opsPage.getByTestId('operations-page')).toBeVisible();
    await expect(opsPage.getByText('Пульс воркеров')).toBeVisible();
    await expect(opsPage.getByTestId('operation-attention-failed-task')).toHaveCount(1);
    await opsPage.getByTestId('operations-repository').selectOption('developer');
    await opsPage.getByTestId('operation-queue-failed').click();
    await expect(opsPage).toHaveURL(/status=failed/);
    await expect(opsPage).toHaveURL(/repository=developer/);
    await expect(opsPage.getByTestId('task-row-failed-task')).toBeVisible();
    await opsPage.goBack();
    const diagnostics = opsPage.getByTestId('operation-details-failed-task').first();
    await diagnostics.click();
    const dialog = opsPage.getByRole('dialog', { name: 'Детали диагностики' });
    await expect(dialog.getByRole('heading', { name: 'Fix validation failure' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Закрыть диагностику' })).toBeFocused();
    await opsPage.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(diagnostics).toBeFocused();
    await opsPage.getByTestId('operation-retry-failed-task').first().click();
    await expect(opsPage.getByTestId('operation-reason')).toBeFocused();
    await opsPage.getByTestId('operation-reason').fill('Retry after validation fix.');
    await opsPage.getByTestId('operation-confirm').click();
    await expect(opsPage.getByTestId('operation-retry-failed-task')).toHaveCount(0);
    await operator.close();
  });

  test('keeps viewer sessions read-only in navigation and workflows', async ({ browser }) => {
    const viewer = await newRolePage(browser, 'viewer');
    const page = viewer.page;

    await page.goto('/tasks');
    await expect(page.getByTestId('nav-create')).toHaveCount(0);
    await expect(page.getByTestId('queue-create-task')).toHaveCount(0);
    await page.getByTestId('task-row-ready-task').click();
    await expect(page.getByTestId('preview-context-button')).toBeVisible();
    await expect(page.getByTestId('command-cancel')).toHaveCount(0);
    await expect(page.getByTestId('command-hold')).toHaveCount(0);

    await page.goto('/tasks/new');
    await expect(page.getByTestId('create-unauthorized')).toBeVisible();
    await expect(page.getByTestId('create-draft')).toBeDisabled();
    await expect(page.getByTestId('create-ready')).toBeDisabled();

    await page.goto('/tasks/operations');
    await expect(page.getByTestId('operations-page')).toBeVisible();
    await expect(page.getByTestId('operation-retry-failed-task')).toHaveCount(0);
    await expect(page.getByTestId('operation-hold-awaiting-task')).toHaveCount(0);

    await page.goto('/tasks/goals');
    await expect(page.getByTestId('goals-page')).toBeVisible();
    await page.goto('/tasks/goals/pm-goal-low-risk');
    await expect(page.getByTestId('goal-detail-page')).toBeVisible();
    await expect(page.getByTestId('goal-approve')).toHaveCount(0);
    await expect(page.getByTestId('goal-reject')).toHaveCount(0);
    await expect(page.getByTestId('goal-propose-tasks')).toHaveCount(0);
    await expect(page.getByTestId('goal-complete')).toHaveCount(0);
    await expect(page.getByTestId('goal-stale')).toHaveCount(0);
    await expect(page.getByTestId('goal-run-analysis')).toHaveCount(0);
    await expect(page.getByTestId('goal-run-replan')).toHaveCount(0);

    await viewer.close();
  });

  test('keeps developer sessions from fanning out project goal tasks', async ({ browser }) => {
    const developer = await newRolePage(browser, 'developer');
    const page = developer.page;

    await page.goto('/tasks/goals/pm-goal-low-risk');
    await expect(page.getByTestId('goal-detail-page')).toBeVisible();
    await expect(page.getByTestId('goal-propose-tasks')).toHaveCount(0);

    await developer.close();
  });

  test('covers accessibility, responsive, and visual smoke baselines', async ({
    browser,
    request,
  }, testInfo) => {
    const developer = await newRolePage(browser, 'developer');
    const page = developer.page;

    await page.goto('/tasks/new');
    await expect(page.getByLabel('Название *')).toBeVisible();
    await page.getByTestId('nav-queue').focus();
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('nav-command-center')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('nav-create')).toBeFocused();

    const contrast = await page.locator('.console-title').evaluate((element) => {
      const parseRgb = (value: string): [number, number, number] => {
        const match = value.match(/\d+(\.\d+)?/g)?.map(Number) ?? [0, 0, 0];
        return [match[0] ?? 0, match[1] ?? 0, match[2] ?? 0];
      };
      const channel = (value: number): number => {
        const normalized = value / 255;
        return normalized <= 0.03928
          ? normalized / 12.92
          : Math.pow((normalized + 0.055) / 1.055, 2.4);
      };
      const luminance = ([red, green, blue]: [number, number, number]): number =>
        0.2126 * channel(red) + 0.7152 * channel(green) + 0.0722 * channel(blue);
      const foreground = luminance(parseRgb(getComputedStyle(element).color));
      const toolbar = element.closest('.console-toolbar') ?? document.body;
      const background = luminance(parseRgb(getComputedStyle(toolbar).backgroundColor));
      const light = Math.max(foreground, background);
      const dark = Math.min(foreground, background);
      return (light + 0.05) / (dark + 0.05);
    });
    expect(contrast).toBeGreaterThan(4.5);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/tasks/operations');
    await expect(page.getByRole('heading', { name: 'Пульс воркеров' })).toBeVisible();
    const desktop = await page.screenshot({
      path: testInfo.outputPath('desktop-operations.png'),
      fullPage: true,
    });
    expect(desktop.byteLength).toBeGreaterThan(1000);

    await page.setViewportSize({ width: 760, height: 860 });
    await page.goto('/tasks');
    await expect(page.getByTestId('task-row-ready-task')).toBeVisible();
    const renderedQueueGroups = page.locator('.surface.queue-group');
    const renderedQueueGroupCount = await renderedQueueGroups.count();
    expect(renderedQueueGroupCount).toBeGreaterThan(0);
    expect(renderedQueueGroupCount).toBeLessThan(16);
    for (const group of await renderedQueueGroups.all()) {
      await expect(group.locator('.task-row').first()).toBeVisible();
    }
    const narrow = await page.screenshot({
      path: testInfo.outputPath('narrow-queue.png'),
      fullPage: true,
    });
    expect(narrow.byteLength).toBeGreaterThan(1000);

    await page.goto('/tasks/goals');
    await expect(page.getByTestId('goals-filter-summary')).toContainText('Показаны все цели');
    await expect(page.getByTestId('goals-page')).toContainText('Проблема');
    await expect(page.getByTestId('goals-page')).toContainText('Ожидаемый результат');
    const narrowGoals = await page.screenshot({
      path: testInfo.outputPath('narrow-goals.png'),
      fullPage: true,
    });
    expect(narrowGoals.byteLength).toBeGreaterThan(1000);

    await page.goto('/tasks/goals/pm-goal-low-risk');
    await expect(page.getByTestId('goal-detail-page')).toContainText('Состояние цели');
    await expect(page.getByTestId('goal-detail-page')).toContainText('Следующий шаг');
    const narrowGoalDetail = await page.screenshot({
      path: testInfo.outputPath('narrow-goal-detail.png'),
      fullPage: true,
    });
    expect(narrowGoalDetail.byteLength).toBeGreaterThan(1000);

    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto('/tasks/long-title-task');
    await expect(page.getByTestId('task-detail')).toContainText('very long task title');
    const detail = await page.screenshot({
      path: testInfo.outputPath('long-title-detail.png'),
      fullPage: true,
    });
    expect(detail.byteLength).toBeGreaterThan(1000);

    await page.getByTestId('command-cancel').click();
    await page
      .getByTestId('command-reason')
      .fill('This is a long operational reason that must remain readable inside the confirmation dialog without overflowing the viewport or hiding the confirmation buttons.');
    const dialog = await page.screenshot({
      path: testInfo.outputPath('confirm-dialog-long-reason.png'),
      fullPage: true,
    });
    expect(dialog.byteLength).toBeGreaterThan(1000);
    await page.keyboard.press('Escape');

    await page.goto('/tasks/operations');
    await expect(page.getByRole('heading', { name: 'Пульс воркеров' })).toBeVisible();
    await request.post('/api/e2e/fail-next-operations');
    await page.getByTestId('operations-refresh').click();
    await expect(page.getByText('Показан последний успешный снимок')).toBeVisible();
    const stale = await page.screenshot({
      path: testInfo.outputPath('operations-stale-refresh.png'),
      fullPage: true,
    });
    expect(stale.byteLength).toBeGreaterThan(1000);

    await mkdir(testInfo.outputDir, { recursive: true });
    await developer.close();
  });
});

test('keeps strategy results and created goals scoped to the selected repository', async ({ page }) => {
  await page.context().setExtraHTTPHeaders(roleHeaders('operator'));
  const analysis = (id: string, repositoryName: string, summary: string) => ({
    id,
    repositoryName,
    analysisKind: 'strategy',
    summary,
    createdAt: '2026-04-29T08:00:00.000Z',
  });
  const alphaResult = 'Completed Alpha strategy';
  const betaResult = 'Latest Beta strategy';
  const lateAlphaResult = 'Late Alpha strategy';
  let releaseLateRun!: () => void;
  let completeLateRoute!: () => void;
  const lateRun = new Promise<void>((resolve) => { releaseLateRun = resolve; });
  const lateRoute = new Promise<void>((resolve) => { completeLateRoute = resolve; });
  let runCount = 0;

  await page.route('**/api/repository-directory', route => route.fulfill({
    json: { repositories: [{ id: 'alpha', name: 'Repo Alpha' }, { id: 'beta', name: 'Repo Beta' }] },
  }));
  await page.route('**/api/project-manager/analyses**', route => route.fulfill({
    json: {
      analyses: new URL(route.request().url()).searchParams.get('repositoryName') === 'beta'
        ? [analysis('beta-history', 'beta', betaResult)]
        : [],
    },
  }));
  await page.route('**/api/project-manager/runs', async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({ mode: 'strategy', repositoryName: 'alpha' });
    const late = ++runCount === 2;
    if (late) await lateRun;
    try {
      await route.fulfill({
        json: {
          result: {
            run: { status: 'completed', proposedGoalIds: [late ? 'goal-alpha-late' : 'goal-alpha'] },
            analysis: analysis(late ? 'alpha-late' : 'alpha-result', 'alpha', late ? lateAlphaResult : alphaResult),
          },
        },
      });
    } finally {
      if (late) completeLateRoute();
    }
  });

  const repository = page.getByTestId('goals-repository');
  const run = page.getByTestId('goals-run-strategy');
  const result = page.getByTestId('goals-strategy-summary');
  const selectRepository = async (label: string, id: string) => {
    await repository.click();
    await page.getByRole('option', { name: label, exact: true }).click();
    await expect(page.getByRole('option', { name: label, exact: true })).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`repositoryName=${id}`));
  };
  const expectBetaResult = async () => {
    await expect(result.locator('summary')).toContainText('Repo Beta');
    await expect(result).toContainText(betaResult);
    await expect(page.getByText(alphaResult, { exact: true })).toBeHidden();
    await expect(page.getByTestId('strategy-goal-link-goal-alpha')).toBeHidden();
  };

  try {
    await page.goto('/tasks/goals?repositoryName=alpha');
    await expect(repository).toContainText('Repo Alpha');
    await run.click();
    await expect(page.getByText(alphaResult, { exact: true })).toBeVisible();
    await expect(page.getByTestId('strategy-goal-link-goal-alpha')).toBeVisible();

    await selectRepository('Repo Beta', 'beta');
    await expectBetaResult();

    await selectRepository('Repo Alpha', 'alpha');
    await run.click();
    await expect.poll(() => runCount).toBe(2);
    await selectRepository('Repo Beta', 'beta');
    await expectBetaResult();
    releaseLateRun();
    await lateRoute;
    await expect(run).not.toHaveClass(/p-button-loading/);
    await expectBetaResult();
    await expect(page.getByText(lateAlphaResult, { exact: true })).toBeHidden();
    await expect(page.getByTestId('strategy-goal-link-goal-alpha-late')).toBeHidden();
  } finally {
    releaseLateRun();
  }
});

test('filters and opens tasks on a narrow screen without reloading the list', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const listRequests: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/tasks') {
      listRequests.push(request.url());
    }
  });
  await page.goto('/tasks/?repository=developer');
  await expect(page.getByTestId('task-row-ready-task')).toBeVisible();

  const menu = page.getByRole('button', { name: 'Меню', exact: true });
  await menu.press('Enter');
  await expect(page.getByTestId('nav-queue')).toHaveAttribute('aria-current', 'location');
  await page.getByRole('button', { name: 'Закрыть меню' }).press('Enter');
  const search = page.getByTestId('queue-search');
  await search.fill('ready queue item');
  await expect(page.getByTestId('task-row-long-title-task')).toBeHidden();
  await expect(page).toHaveURL(/search=ready/);
  expect(listRequests).toHaveLength(2);

  const task = page.getByTestId('task-row-ready-task');
  await task.press('Enter');
  await expect(task).toBeHidden();
  await expect(page.getByTestId('task-detail')).toContainText('Implement ready queue item');
  await expect(page.getByTestId('queue-back')).toBeFocused();
  await page.getByTestId('queue-back').press('Enter');
  await expect(task).toBeFocused();
  await expect(search).toHaveValue('ready queue item');
  await expect(page).toHaveURL(/repository=developer/);
  expect(listRequests).toHaveLength(2);

  await task.press('Enter');
  await expect(page).toHaveURL(/selected=ready-task/);
  await page.goBack();
  await expect(task).toBeFocused();
  await expect(search).toHaveValue('ready queue item');

  await task.press('Enter');
  await page.getByTestId('queue-open-task').click();
  await expect(page).toHaveURL(/\/tasks\/ready-task\?/);
  await menu.click();
  await expect(page.getByTestId('nav-queue')).toHaveAttribute('aria-current', 'location');
});

test('keeps the page within the viewport at 320 pixels', async ({ browser }) => {
  const { page, close } = await newRolePage(browser, 'operator');
  await page.setViewportSize({ width: 320, height: 800 });
  const screens = [
    ['/', page.getByTestId('task-row-ready-task')],
    ['/long-title-task', page.getByTestId('task-detail')],
    ['/new', page.getByTestId('create-title')],
    ['/proposals', page.getByRole('combobox', { name: 'Статус проверки' })],
    ['/goals', page.getByTestId('goal-row-pm-goal-low-risk')],
    ['/goals/pm-goal-low-risk', page.getByRole('heading', { name: 'Stabilize task intake', exact: true })],
    ['/operations', page.getByRole('heading', { name: 'Пульс воркеров', exact: true })],
  ] as const;

  for (const [path, loaded] of screens) {
    await page.goto(`/tasks${path}`);
    await expect(loaded).toBeVisible();
    const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    expect(fits, path).toBe(true);
  }
  await close();
});
