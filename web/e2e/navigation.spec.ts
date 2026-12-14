import { expect, test } from '@playwright/test';

test('search respects permissions and supports keyboard navigation from any section', async ({ page }) => {
  await page.setExtraHTTPHeaders({ 'x-task-tracker-role': 'viewer' });
  await page.goto('/tasks/operations');
  const search = page.getByTestId('quick-search');
  await expect(search).toBeVisible();
  await page.keyboard.press('Control+k');
  const dialog = page.getByRole('dialog', { name: 'Поиск и переход' });
  const query = dialog.getByRole('combobox');
  await expect(query).toBeFocused();
  await expect(dialog.getByRole('option', { name: /Настройки|Новая задача|Конструктор агентов/ })).toHaveCount(0);
  await query.fill('AI Quality Center');
  await expect(dialog.getByRole('option', { name: /Приёмка/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await search.click();
  await expect(query).toHaveValue('');
  await query.fill('ready queue item');
  const hit = dialog.getByRole('option', { name: /Implement ready queue item/ });
  await expect(hit).toHaveAttribute('aria-selected', 'true');
  await query.press('ArrowDown');
  await expect(dialog.getByRole('option', { name: /Искать в очереди/ })).toHaveAttribute('aria-selected', 'true');
  await query.press('ArrowUp');
  await query.press('Enter');
  await expect(page).toHaveURL(/\/tasks\/ready-task$/);
  await expect(page.getByTestId('task-detail')).toContainText('Implement ready queue item');
  await expect(dialog).toBeHidden();
});

test('queue shortcuts use the server, keep the project and apply after reload', async ({ page }) => {
  // The operator workflow changes both statuses on the shared server.
  const fixtures = [
    { id: 'failed-task', title: 'Review failure', status: 'failed' },
    { id: 'acceptance-task', title: 'Acceptance', status: 'human_testing' },
    { id: 'ready-task', title: 'Ready', status: 'ready' },
  ].map(task => ({ ...task, repositoryName: 'developer', updatedAt: new Date().toISOString() }));
  await page.route('**/api/tasks?*', route => {
    const params = new URL(route.request().url()).searchParams;
    const statuses = params.getAll('status');
    const tasks = fixtures.filter(task => task.repositoryName === params.get('repository')
      && (!statuses.length || statuses.includes(task.status)));
    return route.fulfill({ json: { tasks } });
  });
  await page.goto('/tasks/?repository=developer');
  const attention = page.getByTestId('queue-filter-attention');
  await attention.click();
  await expect(attention).toHaveAttribute('aria-pressed', 'true');
  const params = new URL(page.url()).searchParams;
  expect(params.get('repository')).toBe('developer');
  expect(params.getAll('status').sort()).toEqual(['awaiting_human', 'blocked', 'failed']);
  await expect(page.getByTestId('task-row-ready-task')).toHaveCount(0);
  await page.reload();
  await expect(attention).toHaveAttribute('aria-pressed', 'true');
  const group = page.getByRole('button', { name: 'Ошибка', exact: true });
  const row = page.getByTestId('task-row-failed-task');
  await expect(row).toBeVisible();
  await group.press('Enter');
  await expect(row).toBeHidden();
  await group.press('Enter');
  await expect(row).toBeVisible();
  await page.getByTestId('queue-filter-acceptance').click();
  await expect(page.getByTestId('task-row-acceptance-task')).toBeVisible();
  await expect(row).toHaveCount(0);
  await page.getByTestId('queue-filter-all').click();
  await expect(page.getByTestId('task-row-ready-task')).toBeVisible();
  await expect(page).toHaveURL(/repository=developer/);
});

test('small screens keep keyboard focus on closing the menu and recover from a failed lookup', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/tasks/');
  const menu = page.getByRole('button', { name: 'Меню', exact: true });
  await menu.click();
  const queueLink = page.getByTestId('nav-queue');
  await queueLink.press('Control+k');
  await expect(page.getByRole('combobox', { name: 'Поиск задач и разделов' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(queueLink).toBeFocused();
  await queueLink.press('Escape');
  await expect(menu).toBeFocused();
  await page.route('**/api/tasks?*', route => {
    const url = new URL(route.request().url());
    return url.searchParams.get('limit') === '6'
      ? route.fulfill({ status: 503, json: { error: 'Ошибка' } }) : route.continue();
  });
  await page.getByTestId('quick-search').click();
  const dialog = page.getByRole('dialog', { name: 'Поиск и переход' });
  await dialog.getByRole('combobox').fill('ready queue item');
  await expect(dialog).toContainText('Задачи не загрузились');
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await dialog.getByRole('option', { name: /Искать в очереди/ }).click();
  await expect(page.getByTestId('queue-search')).toHaveValue('ready queue item');
  await expect(page.getByTestId('task-row-ready-task')).toBeVisible();
});

test('late task hits do not replace the keyboard selection', async ({ page }) => {
  await page.goto('/tasks/operations');
  let respond!: () => void;
  const waiting = new Promise<void>(resolve => { respond = resolve; });
  await page.route('**/api/tasks?*', async route => {
    await waiting;
    await route.fulfill({ json: { tasks: [{ id: 'example', title: 'Моя очередь', status: 'ready' }] } });
  });
  await page.getByTestId('quick-search').click();
  const dialog = page.getByRole('dialog', { name: 'Поиск и переход' });
  const query = dialog.getByRole('combobox');
  await query.fill('очередь');
  await query.press('ArrowDown');
  const shortcut = dialog.getByRole('option', { name: /Искать в очереди/ });
  await expect(shortcut).toHaveAttribute('aria-selected', 'true');
  respond();
  await expect(dialog.getByRole('option', { name: /Моя очередь/ })).toBeVisible();
  await expect(shortcut).toHaveAttribute('aria-selected', 'true');
  await query.press('Enter');
  await expect(page.getByTestId('queue-search')).toHaveValue('очередь');
});

test('returning to a collapsed task restores focus to its group heading', async ({ page }) => {
  await page.goto('/tasks/');
  await page.getByTestId('task-row-ready-task').press('Enter');
  const back = page.getByTestId('queue-back');
  await expect(back).toBeFocused();
  const group = page.getByRole('button', { name: 'Готова', exact: true });
  await group.press('Enter');
  await back.click();
  await expect(group).toBeFocused();
});
