import { expect, test, type Page } from '@playwright/test';
import type { DiagnosticMode, ProjectDiagnosticsDto, SettingsViewDto } from '../src/app/models/settings.dto';

const definition = {
  name: 'Портал заказов', connectionId: 'git', gitlabProjectId: '44', baseBranch: 'release',
  testCommand: 'npm test', lintCommand: 'npm run lint', typeCheckCommand: 'npm run typecheck',
  buildCommand: 'npm run build', maxFixAttempts: 2, timeoutSeconds: 60,
};

async function openSettings(page: Page) {
  const view: SettingsViewDto = {
    revision: 15, workers: [], allowedOrigins: ['https://gitlab.test'],
    connections: [{ id: 'git', name: 'GitLab', origin: 'https://gitlab.test', revision: 1, credentialConfigured: true }],
    projects: [
      { id: 'site', revision: 4, desired: definition, status: 'ready', enabled: true,
        active: { revision: 4, definition, cloneUrl: 'https://gitlab.test/team/site.git' } },
      { id: 'shop', revision: 2, desired: { ...definition, name: 'Склад', gitlabProjectId: '51' },
        enabled: false, status: 'draft' },
    ],
  };
  const requests: DiagnosticMode[] = [];
  await page.route('**/api/session', route => route.fulfill({ json: {
    user: { id: 'admin', service: 'human' }, role: 'admin', authMode: 'trusted_proxy',
    capabilities: { canManageSettings: true, managedProjects: true, canCreateTask: true, canReadTasks: true },
    apiPath: '/api', uiPath: '/tasks', generatedAt: '2026-12-14T05:30:08Z',
  } }));
  await page.route('**/api/settings', route => route.fulfill({ json: view }));
  await page.route('**/api/settings/projects/*/diagnostics', route => {
    const request = route.request();
    expect(request.method()).toBe('POST');
    const { mode } = request.postDataJSON();
    expect(request.postDataJSON()).toEqual({ expectedRevision: view.revision, mode });
    requests.push(mode);
    if (request.url().endsWith('/shop/diagnostics')) {
      return route.fulfill({ status: 409, json: { error: 'Проект занят исполнителем или проверкой. Повторите диагностику позже.' } });
    }
    expect(request.url()).toContain('/site/diagnostics');
    const report: ProjectDiagnosticsDto = {
      projectId: 'site', projectRevision: 4, checkedAt: '2026-12-14T05:30:08Z', mode,
      status: mode === 'inspect' ? 'warn' : 'fail', canValidate: true,
      checks: [
        { id: 'project', label: 'Состояние проекта', status: 'pass', detail: 'Включена последняя версия проекта.' },
        { id: 'gitlab', label: 'Доступ к GitLab', status: 'pass', detail: 'Репозиторий доступен.', durationMs: 108 },
        { id: 'checkout', label: 'Рабочая копия', status: 'pass', detail: 'Базовая ветка доступна.' },
        { id: 'isolation', label: 'Изоляция', status: 'pass', detail: 'Изоляция доступна.' },
        { id: 'model', label: 'Запрос к модели', status: 'skipped', detail: 'Модель не вызывалась.' },
        { id: 'publish', label: 'Публикация в GitLab', status: 'skipped', detail: 'Публикация не выполнялась.' },
        { id: 'permissions', label: 'Права на создание MR', status: 'warn', detail: 'Роль может быть недостаточной.',
          hint: 'Проверьте разрешения токена.' },
      ],
    };
    if (mode === 'validate') {
      report.checks.push(
        { id: 'typecheck', label: 'Проверка типов', status: 'pass', detail: 'Типы проверены.', durationMs: 727 },
        { id: 'lint', label: 'Линтер', status: 'pass', detail: 'Линтер завершился успешно.', durationMs: 387 },
        { id: 'tests', label: 'Тесты', status: 'fail', detail: 'Тесты завершились с ошибкой.',
          hint: 'Проверьте зависимости проекта.', durationMs: 1310 },
        { id: 'build', label: 'Сборка', status: 'skipped', detail: 'Сначала исправьте ошибки тестов.' },
      );
    }
    return route.fulfill({ json: report });
  });
  await page.goto('/tasks/settings');
  await expect(page.getByTestId('project-diagnostics')).toHaveCount(2);
  return { view, requests };
}

test('admin reviews readiness and explicitly confirms isolated checks on mobile', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  const { requests } = await openSettings(page);
  const card = page.getByRole('article', { name: definition.name });
  const panel = card.getByTestId('diagnostics-panel');
  expect(requests).toEqual([]);
  await card.getByRole('button', { name: 'Проверить готовность', exact: true }).click();
  await expect(panel).toContainText('Портал заказов · v4');
  await expect(panel.locator('time')).toHaveAttribute('datetime', '2026-12-14T05:30:08Z');
  await expect(panel.getByText('Проверьте разрешения токена.')).toBeVisible();
  await expect(panel.getByText('Доступ к GitLab')).toBeHidden();
  await panel.getByTestId('diagnostics-expand').click();
  await expect(panel.getByText('Репозиторий доступен.')).toBeHidden();
  await panel.getByText('Доступ к GitLab').click();
  await expect(panel.getByText('Репозиторий доступен.')).toBeVisible();
  await panel.getByTestId('diagnostics-expand').click();
  await page.screenshot({ path: testInfo.outputPath('readiness-desktop.png'), fullPage: true });

  const validate = panel.getByTestId('diagnostics-validate');
  await validate.click();
  const confirm = panel.getByTestId('diagnostics-confirmation');
  await expect(confirm).toContainText('без сети');
  await expect(confirm.locator('code')).toHaveText(['npm run typecheck', 'npm run lint', 'npm test', 'npm run build']);
  await page.keyboard.press('Escape');
  await expect(validate).toBeFocused();
  expect(requests).toEqual(['inspect']);

  await page.setViewportSize({ width: 320, height: 720 });
  await validate.click();
  await expect(confirm).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await panel.getByRole('button', { name: 'Запустить в изоляции' }).click();
  await expect(panel.getByText('Проверьте зависимости проекта.')).toBeVisible();
  await expect(panel.getByText('Пропущено', { exact: true })).toBeVisible();
  expect(requests).toEqual(['inspect', 'validate']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.screenshot({ path: testInfo.outputPath('readiness-mobile.png'), fullPage: true });
});

test('stale approvals and filtered-out projects cannot re-run diagnostics', async ({ page }) => {
  const { view, requests } = await openSettings(page);
  const card = page.getByRole('article', { name: definition.name });
  await card.getByTestId('project-diagnostics').click();
  await card.getByTestId('diagnostics-validate').click();
  await expect(card.getByTestId('diagnostics-confirm')).toBeVisible();
  view.revision++;
  await page.getByRole('button', { name: 'Обновить состояние' }).click();
  await expect(card.getByTestId('diagnostics-error')).toContainText('Настройки изменились');
  await expect(card.getByTestId('diagnostics-confirm')).toHaveCount(0);
  await card.getByTestId('diagnostics-repeat').click();
  await expect(card.getByTestId('diagnostics-validate')).toBeVisible();
  const filter = page.getByTestId('settings-project-search');
  await filter.fill('Склад');
  await expect(page.getByTestId('diagnostics-panel')).toHaveCount(0);
  await filter.clear();
  await expect(card.getByTestId('project-diagnostics')).toHaveAttribute('aria-expanded', 'false');
  const other = page.getByRole('article', { name: 'Склад' });
  await other.getByTestId('project-diagnostics').click();
  await expect(other.getByTestId('diagnostics-error')).toContainText('Проект занят');
  await expect(page.getByTestId('diagnostics-validate')).toHaveCount(0);
  expect(requests).toEqual(['inspect', 'inspect', 'inspect']);
});
