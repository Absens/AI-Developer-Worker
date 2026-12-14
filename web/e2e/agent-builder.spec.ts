import { test, expect, type Page } from '@playwright/test';
import type { ProjectDefinitionDto, SettingsViewDto } from '../src/app/models/settings.dto';

const definition: ProjectDefinitionDto = {
  name: 'Платформа заказов', connectionId: 'git', gitlabProjectId: '42', baseBranch: 'main',
  testCommand: 'npm test', lintCommand: 'npm run lint', timeoutSeconds: 1800, maxFixAttempts: 2,
  tokenBudget: 250000, minCoveragePercent: 81, coverageCommand: 'npm run coverage', coverageReportFile: 'coverage/summary.json',
};

async function openBuilder(page: Page, admin = true) {
  const view: SettingsViewDto = {
    revision: 17, allowedOrigins: ['https://gitlab.test'], workers: [],
    connections: [{ id: 'git', name: 'GitLab', origin: 'https://gitlab.test', revision: 2, credentialConfigured: true }],
    projects: [
      { id: 'other', revision: 1, desired: { ...definition, name: 'Магазин', gitlabProjectId: '41' }, enabled: false, status: 'draft' },
      { id: 'orders', revision: 3, desired: definition, enabled: true, status: 'ready',
        active: { revision: 3, definition, cloneUrl: 'https://gitlab.test/team/orders.git' } },
    ],
  };
  await page.route('**/api/session', route => route.fulfill({ json: {
    user: { id: 'test', service: 'human' }, role: admin ? 'admin' : 'viewer', authMode: 'trusted_proxy',
    apiPath: '/api', uiPath: '/tasks', generatedAt: '2026-11-11T00:00:00Z',
    capabilities: { canManageSettings: admin, managedProjects: true, canReadTasks: true },
  } }));
  await page.route('**/api/settings**', route => {
    expect(admin).toBe(true);
    const request = route.request();
    if (request.method() !== 'GET') {
      expect(request.method()).toBe('PUT');
      expect(new URL(request.url()).pathname).toBe('/api/settings/projects/orders/team');
      const body = request.postDataJSON();
      if (body.expectedRevision !== view.revision) return route.fulfill({ status: 409, json: { error: 'Версия изменилась' } });
      expect(Object.keys(body).sort()).toEqual(['agentProfiles', 'expectedRevision', 'teamModeEnabled']);
      const desired = { ...view.projects[1].desired, teamModeEnabled: body.teamModeEnabled, agentProfiles: body.agentProfiles };
      view.revision++;
      Object.assign(view.projects[1], { revision: 4, desired, status: 'pending' });
    }
    return route.fulfill({ json: view });
  });
  await page.goto('/tasks/agents?project=orders');
  await expect(page.getByTestId('agent-builder')).toBeVisible();
  return view;
}

test('builds a scoped project team, preserves existing checks and handles a stale revision', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const view = await openBuilder(page);
  const field = (id: string) => page.getByTestId(id);
  await expect(field('nav-agents').first()).toBeVisible();
  await expect(field('agents-project')).toHaveValue('orders');
  await field('agents-team').check();
  await field('agents-template').selectOption('backend');
  await field('agents-add').click();
  await field('agent-name').fill('Инженер API');
  await field('agent-id').fill('orders-api');
  await field('agent-specialty').fill('Расчёт стоимости заказа');
  await field('agent-instructions').fill('Сохраняй контракт API.\nПроверяй округление.');
  await field('agent-model').fill('project-model');
  await field('agent-budget').fill('85000');
  await field('agent-paths').fill('../');
  await expect(field('agents-save')).toBeDisabled();
  await field('agent-paths').fill('src/orders/\ntests/orders.spec.ts');
  await field('agent-duplicate').click();
  await expect(field('agent-id')).toHaveValue('orders-api-2');
  await expect(field('agent-enabled')).not.toBeChecked();
  await field('agent-delete').click();
  await field('agent-confirm-delete').click();
  for (const role of ['planner', 'reviewer']) {
    await field('agents-template').selectOption(role);
    await field('agents-add').click();
    await expect(field('agent-paths')).toHaveCount(0);
  }
  await field('agent-0').click();
  await page.setViewportSize({ width: 1440, height: 1450 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: testInfo.outputPath('desktop.png'), fullPage: true });
  await field('agents-save').click();
  await expect(field('agents-notice')).toBeVisible();
  await expect(field('agents-status')).toContainText('Ожидает применения');
  expect(view.projects[1].desired).toMatchObject({
    ...definition, teamModeEnabled: true,
    agentProfiles: [
      { id: 'orders-api', role: 'backend', enabled: true, name: 'Инженер API', specialty: 'Расчёт стоимости заказа',
        instructions: 'Сохраняй контракт API.\nПроверяй округление.', budget: 85000, model: 'project-model',
        writePaths: ['src/orders/', 'tests/orders.spec.ts'] },
      { role: 'planner', writePaths: [] }, { role: 'reviewer', writePaths: [] },
    ],
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(field('agent-name')).toHaveValue('Инженер API');
  await expect(field('agents-save')).toBeDisabled();
  await expect(field('agent-budget')).toHaveValue('85000');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: testInfo.outputPath('mobile.png'), fullPage: true });
  await field('agent-name').fill('Черновик API');
  page.once('dialog', dialog => dialog.dismiss());
  await field('agents-project').selectOption('other');
  await expect(field('agents-project')).toHaveValue('orders');
  view.revision++;
  await field('agents-save').click();
  await expect(field('agents-error')).toContainText('другой сессии');
  await expect(field('agent-name')).toHaveValue('Черновик API');
  await expect(field('agents-save')).toBeDisabled();
  page.once('dialog', dialog => dialog.accept());
  await field('agents-refresh').click();
  await expect(field('agent-name')).toHaveValue('Инженер API');
});

test('viewers cannot load team settings from a direct link', async ({ page }) => {
  await openBuilder(page, false);
  await expect(page.getByTestId('nav-agents')).toHaveCount(0);
  await expect(page.getByTestId('agents-project')).toHaveCount(0);
  await expect(page.getByTestId('agent-builder')).toContainText('администратору');
});
