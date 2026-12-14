import { expect, test, type Page } from '@playwright/test';
import type { PremergeReview, Report } from '../src/app/models/quality.dto';

const version = {
  expectedRevisionNumber: 3, expectedUpdatedAt: '2026-12-14T08:12:07.000Z',
  expectedCommit: 'ab'.repeat(20), expectedValidationId: 'validation-2', expectedMergeRequestIid: 54,
};
const mr: PremergeReview = {
  commit: version.expectedCommit, validationId: version.expectedValidationId, iid: 54, targetBranch: 'main',
  canApprove: true, canRework: true, approved: false, released: false,
  criteria: [
    { id: 'C1', text: 'Скидка учитывается в итоговой сумме', status: 'passed',
      check: 'Пересчитать сумму после применения промокода', gate: 'tests', evidence: 'Проверены скидки 5% и 10%.' },
    { id: 'C2', text: 'Промокод можно ввести с телефона', status: 'manual',
      check: 'Проверить «ЛЕТО» на узком экране', evidence: 'Нужна ручная проверка.' },
  ],
  preview: { available: true, path: '/cart/', expiresAt: '2099-12-15T08:12:07.000Z' },
};
const task: Report = {
  id: 'STORE-48', title: 'Добавить промокод в корзину', repository: 'shop', status: 'review', premergePending: true,
  updatedAt: version.expectedUpdatedAt, state: 'attention', revision: 3, canAccept: false, canRework: false, risk: 'low',
  fixes: 0, criteria: [], summary: 'В корзине можно применить скидку по промокоду.', reasons: [], usage: [],
  attempts: [{ time: version.expectedUpdatedAt, status: 'passed', current: true, gates: [] }],
  reviews: [{ time: version.expectedUpdatedAt, commit: version.expectedCommit, current: true, verdict: 'approve',
    summary: 'Изменения соответствуют задаче.', blockers: [], warnings: [], checks: [] }],
  premerge: mr, mr: { iid: 54, url: 'https://gitlab.example.org/shop/-/merge_requests/54' },
};
const path = '/api/quality/STORE-48';

async function setup(page: Page, role = 'developer', premerge = mr) {
  const report: Report = { ...task, premerge: structuredClone(premerge) };
  await page.context().setExtraHTTPHeaders({ 'x-task-tracker-role': role });
  await page.route('**/api/quality**', route => {
    const list = new URL(route.request().url()).pathname === '/api/quality';
    return route.fulfill({ json: list ? { tasks: [
      { ...task, status: 'done', state: 'accepted', id: 'older', premergePending: false }, report,
    ], limited: false } : report });
  });
  return report;
}

test('developer filters pending changes and signs only the displayed commit after manual checks', async ({ page }) => {
  const report = await setup(page);
  const approvals: unknown[] = [];
  await page.route('**' + path + '/approve', route => {
    approvals.push(route.request().postDataJSON());
    Object.assign(report.premerge!, { approved: true, canApprove: false, canRework: false });
    return route.fulfill({ json: { taskId: task.id } });
  });
  await page.goto('/tasks/quality');
  await page.getByTestId('quality-premerge-filter').click();
  await expect(page.getByTestId('quality-task-older')).toHaveCount(0);
  await page.getByTestId('quality-task-STORE-48').click();
  await expect(page).toHaveURL(/stage=premerge/);
  await expect(page.getByTestId('quality-premerge')).toContainText('MR !54 → main');
  await expect(page.getByTestId('quality-accept')).toHaveCount(0);
  const approve = page.getByTestId('quality-approve');
  const manual = page.getByTestId('quality-criterion-check');
  await expect(approve).toBeDisabled();
  await expect(manual).toHaveCount(1);
  await manual.check();
  await approve.click();
  const confirm = page.getByTestId('quality-confirm');
  await expect(confirm).toBeDisabled();
  await page.getByTestId('quality-reason').fill('Скидка применена и на телефоне');
  await manual.uncheck();
  await expect(confirm).toBeDisabled();
  await manual.check();
  expect(approvals).toHaveLength(0);
  await confirm.click();
  await expect(approve).toHaveCount(0);
  await expect(page.getByTestId('quality-premerge')).toContainText('Изменения одобрены');
  expect(approvals).toEqual([{ ...version, reason: 'Скидка применена и на телефоне', confirmedCriteria: ['C2'] }]);
});

test('failed criterion allows feedback but never approval or reuse after a conflict', async ({ page }) => {
  await setup(page, 'developer', { ...mr, canApprove: false, criteria: [{ ...mr.criteria[0], status: 'failed' }] });
  await page.route('**' + path + '/rework', route => {
    expect(route.request().postDataJSON()).toEqual({ ...version, reason: 'Не учтена скидка', confirmedCriteria: [] });
    return route.fulfill({ status: 409, json: { error: 'Изменился коммит.' } });
  });
  await page.goto('/tasks/quality/STORE-48');
  await expect(page.getByTestId('quality-criterion')).toContainText('Ошибка');
  await expect(page.getByTestId('quality-approve')).toHaveCount(0);
  await page.getByTestId('quality-rework').click();
  await page.getByTestId('quality-reason').fill('Не учтена скидка');
  await page.getByTestId('quality-confirm').click();
  await expect(page.getByRole('alert')).toContainText('Изменился коммит.');
  await expect(page.getByTestId('quality-confirm')).toBeDisabled();
  await expect(page.getByTestId('quality-preview')).toHaveCount(0);
});

test('viewer interacts with real browser frames through the preview API on desktop and phone', async ({ page }, info) => {
  await setup(page, 'viewer');
  const remote = await page.context().newPage();
  const opened: string[] = [];
  const actions: string[] = [];
  const typed: string[] = [];
  let discountedFrame = '';
  await page.route('**' + path + '/preview', async route => {
    const request = route.request();
    expect(request.method()).toBe('POST');
    const body = request.postDataJSON();
    expect(body).toMatchObject(version);
    actions.push(body.action);
    if (body.action === 'open') {
      expect(body.sessionId).toBeUndefined();
      opened.push(body.viewport);
      await remote.setViewportSize(body.viewport === 'mobile' ? { width: 390, height: 844 } : { width: 1440, height: 900 });
      await remote.setContent(`<!doctype html><html lang="ru"><style>
        body { margin: 0; padding: 48px 6%; font: 20px system-ui; color: #23384e; min-height: 1800px }
        input, button { font: inherit; margin: 4px; padding: 10px; border-radius: 6px; border: 1px solid #456 }
        button { color: white; background: #10665c; }
      </style><h1>Корзина</h1><p>Сумма заказа · 1 000 ₽</p>
        <input aria-label="Промокод" placeholder="Промокод">
        <button onclick="setTimeout(() => document.querySelector('p').textContent = 'Со скидкой · 900 ₽', 350)">Применить</button>
      </html>`);
    } else {
      expect(body.sessionId).toBe('browser-' + opened.length);
      switch (body.action) {
        case 'click': await remote.mouse.click(body.x, body.y); break;
        case 'type': typed.push(body.text); await remote.keyboard.insertText(body.text); break;
        case 'key': await remote.keyboard.press(body.key); break;
        case 'scroll': await remote.mouse.wheel(0, body.deltaY); break;
        case 'close': return route.fulfill({ json: { closed: true } });
        case 'refresh': break;
        default: throw new Error('Unexpected action');
      }
    }
    const discounted = body.action === 'refresh' && (await remote.locator('p').textContent())?.includes('900 ₽');
    const jpeg = await remote.screenshot({ type: 'jpeg' });
    const image = 'data:image/jpeg;base64,' + jpeg.toString('base64');
    if (discounted) discountedFrame = image;
    return route.fulfill({ json: { sessionId: 'browser-' + opened.length, image, ...remote.viewportSize() } });
  });

  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.goto('/tasks/quality/STORE-48');
  const preview = page.getByTestId('quality-preview');
  await expect(preview).toContainText('Не вводите пароли');
  await expect(page.getByTestId('quality-approve')).toHaveCount(0);
  await expect(page.getByTestId('quality-criterion-check')).toHaveCount(0);
  expect(actions).toHaveLength(0);
  await page.getByTestId('preview-open').click();
  const frame = page.getByTestId('preview-frame');
  await expect(frame.locator('img')).toHaveAttribute('width', '1440');
  await page.screenshot({ path: info.outputPath('preview-desktop.png'), fullPage: true });

  await page.setViewportSize({ width: 360, height: 780 });
  await page.getByTestId('preview-mobile').click();
  await expect(frame.locator('img')).toHaveAttribute('width', '390');
  expect(opened).toEqual(['desktop', 'mobile']);
  await expect(frame).toHaveAttribute('aria-disabled', 'false');
  const field = (await remote.locator('input').boundingBox())!;
  const shown = (await frame.boundingBox())!;
  await frame.click({ position: { x: (field.x + field.width / 2) * shown.width / 390, y: (field.y + field.height / 2) * shown.height / 844 } });
  await expect(remote.locator('input')).toBeFocused();
  const text = page.getByTestId('preview-text');
  await text.fill('token=demo');
  await page.getByTestId('preview-type').click();
  await expect(preview.getByRole('alert')).toContainText('Ввод отклонён');
  expect(typed).toHaveLength(0);
  await text.fill('ЛЕТО');
  await page.getByTestId('preview-type').click();
  await expect(remote.locator('input')).toHaveValue('ЛЕТО');
  await preview.getByRole('button', { name: 'Tab', exact: true }).click();
  await expect(remote.locator('button')).toBeFocused();
  await preview.getByRole('button', { name: 'Enter', exact: true }).click();
  await expect(frame).toHaveAttribute('aria-disabled', 'false');
  await expect(remote.locator('p')).toContainText('900 ₽');
  await expect.poll(async () => !!discountedFrame && (await frame.locator('img').getAttribute('src')) === discountedFrame).toBe(true);
  expect(actions).toContain('refresh');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await page.screenshot({ path: info.outputPath('preview-mobile.png'), fullPage: true });
  await page.getByTestId('preview-down').click();
  await expect.poll(() => remote.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await page.getByTestId('preview-close').click();
  await expect.poll(() => actions.at(-1)).toBe('close');
  await expect(frame).toHaveCount(0);
  await remote.close();
});
