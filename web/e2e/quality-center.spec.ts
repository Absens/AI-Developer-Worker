import { test, expect, type Page } from '@playwright/test';
import type { Report } from '../src/app/models/quality.dto';

const time = '2026-12-14T08:12:07.000Z';
const report: Report = {
  id: 'STORE-48', repository: 'shop', title: 'Показывать скидку в корзине',
  updatedAt: time, status: 'human_testing', state: 'ready', risk: 'low', revision: 3,
  summary: 'В корзине видны сумма до скидки, размер скидки и итог к оплате.',
  reasons: [], criteria: ['Скидка пересчитывается после изменения количества товаров.'],
  canRework: true, canAccept: true, durationMs: 1080000, fixes: 1,
  attempts: [
    { time, status:'passed', current:true, gates:[
      {id:'lint', label:'Линтер', status:'passed', durationMs:3200},
      {id:'tests', label:'Тесты', status:'passed', durationMs:12500},
      {id:'coverage', label:'Покрытие', status:'passed', coveragePercent:92, coverageThreshold:85},
      {id:'visual_qa', label:'Визуальная проверка', status:'passed', durationMs:18500},
      {id:'sast', label:'Статический анализ', status:'skipped'},
    ] },
    { time, status:'failed', current:false, gates:[
      {id:'tests',label:'Тесты',status:'failed',diagnostic:'Ошибка округления'},
    ] },
  ],
  reviews: [{
    time, current:true, commit:'e45f'.repeat(10), verdict:'approve',
    summary:'Критерии выполнены.', blockers:[], warnings:[],
    checks:[
      {id:'product', label:'Соответствие задаче',status:'passed',reason:'В итогах видны обе суммы.'},
      {id:'architecture', label:'Архитектура',status:'passed',reason:'Расчёт остался в сервисе корзины.'},
      {id:'logic', label:'Логика и данные',status:'passed',reason:'Суммы хранятся в копейках.'},
      {id:'security', label:'Безопасность',status:'passed',reason:'Размер скидки берётся с сервера.'},
      {id:'qa', label:'Покрытие сценариев',status:'passed',reason:'Добавлены проверки округления.'},
      {id:'ui', label:'Интерфейс и доступность',status:'passed',reason:'Добавлены подписи для скринридеров.'},
    ],
  }],
  usage:[{model:'test-model',input:1000000,cached:500000,output:250000,unknown:0}],
  mr:{url:'https://gitlab.example.org/shop/-/merge_requests/12',iid:12},
};

async function mock(page: Page, role: string) {
  await page.context().setExtraHTTPHeaders({'x-task-tracker-role':role,'x-task-tracker-user':'reader'});
  await page.route('**/api/repository-directory', route => route.fulfill({ json:{repositories:[{id:'shop',name:'Магазин'}]} }));
  await page.route('**/api/quality**', route => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({json:path.endsWith('/quality') ? {tasks:[report],limited:false} : report});
  });
}

test('developer checks costs, sees past failures and returns the selected revision', async ({page},info) => {
  await mock(page,'developer');
  await page.goto('/tasks/quality');
  await page.getByTestId('quality-project').selectOption('shop');
  await expect(page).toHaveURL(/repository=shop/);
  await page.getByTestId('quality-status').selectOption('human_testing');
  await page.getByTestId('quality-task-STORE-48').click();
  await expect(page.getByTestId('quality-report')).toContainText('Расчёт остался');
  await page.screenshot({path:info.outputPath('quality.png'),fullPage:true});
  await page.getByText('Предыдущие проверки',{exact:false}).click();
  await expect(page.getByText('Ошибка округления')).toBeVisible();
  await page.getByText('Токены и стоимость',{exact:false}).click();
  await page.getByLabel('Ввод',{exact:true}).fill('2');
  await page.getByLabel('Кэш',{exact:true}).fill('1');
  await page.getByLabel('Вывод',{exact:true}).fill('4');
  await expect(page.getByTestId('quality-report')).toContainText('2,50');
  await page.getByTestId('quality-rework').click();
  await expect(page.getByTestId('quality-confirm')).toBeDisabled();
  await page.getByTestId('quality-reason').fill('Проверьте пустую корзину');
  const sent = page.waitForRequest(r => r.url().endsWith('/STORE-48/rework'));
  await page.getByTestId('quality-confirm').click();
  expect((await sent).postDataJSON()).toEqual({reason:'Проверьте пустую корзину',expectedRevisionNumber:3,expectedUpdatedAt:time});
  await expect(page.getByText(/поставлена в очередь на доработку/)).toBeVisible();
});

test('viewer can read a narrow report without decision controls', async ({page},info) => {
  await mock(page,'viewer');
  await page.setViewportSize({width:390,height:844});
  await page.goto('/tasks/quality/STORE-48');
  await expect(page.getByTestId('quality-report')).toContainText('Пропущено');
  await expect(page.getByTestId('quality-accept')).toHaveCount(0);
  await expect(page.getByTestId('quality-rework')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({path:info.outputPath('mobile.png'),fullPage:true});
});

test('acceptance requires confirmation and a stale report blocks resubmission', async ({page}) => {
  await mock(page,'developer');
  let posted = 0;
  await page.route('**/api/quality/STORE-48/accept', route => {
    posted++;
    expect(route.request().postDataJSON()).toEqual({
      expectedUpdatedAt:time, expectedRevisionNumber:3, reason:'Итог совпадает',
    });
    return route.fulfill({status:409,json:{error:'Ревизия изменилась.'}});
  });
  await page.goto('/tasks/quality/STORE-48');
  await page.getByTestId('quality-accept').click();
  await page.getByTestId('quality-reason').fill('Итог совпадает');
  expect(posted).toBe(0);
  await page.getByTestId('quality-confirm').click();
  await expect(page.getByTestId('quality-confirm')).toBeDisabled();
  await expect(page.getByTestId('quality-report')).toContainText('Ревизия изменилась.');
  expect(posted).toBe(1);
});
