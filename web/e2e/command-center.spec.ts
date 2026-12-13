import { test, expect } from '@playwright/test';

test('operator sees scoped usage, can request a pause and calculate model costs', async ({page}, testInfo) => {
  await page.context().setExtraHTTPHeaders({'x-task-tracker-role':'operator','x-task-tracker-user':'ops'});
  const time = new Date().toISOString();
  const task = { id:'DEV-12', title:'Проверить расчёт суммы', project:'demo', status:'implementing',
    agents:['qa/cart','backend/api'], worker:'worker-1', fixes:0 };
  const entry = {id:'1',taskId:task.id,time,kind:'analysis',message:'Проверить границы округления'};
  await page.route('**/api/command-center?*', route => route.fulfill({ json:{
    generatedAt:time, projects:[{id:'demo',name:'Магазин'}], tasks:[task], feed:[entry], decisions:[entry],
    usage:[{agent:'qa/cart',taskId:task.id,project:'demo',model:'test-model',input:1000000,cached:500000,
      output:250000,calls:1,completed:1,unknown:0,milliseconds:1000}],
  }}));
  await page.route('**/api/command-center/control',route => route.fulfill({json:{ok:true}}));
  await page.goto('/tasks/command-center');
  await expect(page.getByTestId('command-center')).toContainText('qa/cart');
  await expect(page.getByRole('button',{name:'Память',exact:true})).toHaveCount(0);
  await page.screenshot({path:testInfo.outputPath('team.png'),fullPage:true});
  await page.getByRole('button',{name:'Пауза'}).click();
  const request = page.waitForRequest(r => r.url().endsWith('/command-center/control'));
  await page.getByRole('button',{name:'Подтвердить'}).click();
  expect((await request).postDataJSON()).toMatchObject({id:task.id,action:'pause',status:task.status});
  await expect(page.getByText(/Запрос отправлен/)).toBeVisible();
  await page.setViewportSize({width:390,height:844});
  await page.getByRole('button',{name:'Аналитика'}).click();
  await page.locator('summary').click();
  await page.getByLabel('Ввод',{exact:true}).fill('2');
  await page.getByLabel('Кэш',{exact:true}).fill('1');
  await page.getByLabel('Вывод',{exact:true}).fill('4');
  await expect(page.getByTestId('command-center')).toContainText('2,50');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({path:testInfo.outputPath('cost.png'),fullPage:true});
  await page.getByRole('button',{name:'Решения'}).click();
  await expect(page.getByText(entry.message)).toBeVisible();
});

test('admin reviews rules for the selected project', async ({page}) => {
  await page.context().setExtraHTTPHeaders({'x-task-tracker-role':'admin','x-task-tracker-user':'admin'});
  await page.route('**/api/command-center?*', route => route.fulfill({ json:{
    generatedAt:new Date().toISOString(), projects:[{id:'demo',name:'Магазин'}], tasks:[], feed:[], decisions:[], usage:[],
  }}));
  await page.route('**/api/command-center/lessons?repository=demo',route => route.fulfill({json:{rules:[{
    id:'learn-test',title:'Расчёты',instruction:'Проверяй точность',scope:'api',state:route.request().method()==='POST'?'approved':'pending'
  }]}}));
  await page.goto('/tasks/command-center');
  await page.getByRole('button',{name:'Память',exact:true}).click();
  await page.getByLabel('Проект',{exact:true}).selectOption('demo');
  await page.getByRole('button',{name:'Утвердить'}).click();
  await expect(page.getByRole('button',{name:'Отозвать'})).toBeVisible();
});
