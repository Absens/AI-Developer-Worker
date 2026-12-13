import { test, expect } from '@playwright/test';

test('workspace keeps a reviewed plan in its project and shows agent activity', async ({page}, testInfo) => {
  await page.context().setExtraHTTPHeaders({'x-task-tracker-role':'admin','x-task-tracker-user':'admin'});
  await page.route('**/api/session', async route => {
    const response = await route.fetch();
    const session = await response.json();
    session.capabilities.canUseWorkspace = true;
    await route.fulfill({ json: session });
  });
  await page.route('**/api/repository-directory', route => route.fulfill({json:{repositories:[
    {id:'a',name:'Альфа'}, {id:'b',name:'Бета'},
  ]}}));
  const time = new Date().toISOString();
  const question = 'Проверь тесты';
  const chat = {id:'chat', turns:[{question,answer:'Добавить тест для корзины',model:'test',time,
    usage:{input:1000000,cachedInput:500000,output:250000}}]};
  const result = {threads:[{id:'chat',title:question,time}],chat};
  let approved = false;
  await page.route('**/api/workspace', async route => {
    const body = route.request().postDataJSON();
    if (body.action === 'send') {
      expect(body.file.text).toBe('пример');
      expect(body.repository).toBe('a');
      return route.fulfill({contentType:'application/x-ndjson',body:JSON.stringify({progress:'Проверяю'})+'\n'+JSON.stringify({result})+'\n'});
    }
    if (body.action === 'approve') {
      expect(body.plan).toBe('Проверить пустую корзину');
      expect(body.version).toBe(1);
      approved = true;
    }
    return route.fulfill({json:body.id ? { ...result, chat:{...chat,taskId:'DEV-2',plan:body.plan},
      activity:{status:'implementing',agents:['developer/cart'],feed:[]}} : {threads:[]}});
  });
  await page.goto('/tasks/workspace');
  await page.getByLabel('Сообщение').fill(question);
  await page.locator('input[type=file]').setInputFiles({name:'sample.md',mimeType:'text/plain',buffer:Buffer.from('пример')});
  await page.getByRole('button',{name:'Отправить'}).click();
  await expect(page.getByText('Добавить тест для корзины')).toBeVisible();
  await page.locator('summary').first().click();
  await page.getByLabel('Ввод',{exact:true}).fill('2');
  await page.getByLabel('Кэш',{exact:true}).fill('1');
  await page.getByLabel('Вывод',{exact:true}).fill('4');
  await expect(page.locator('summary').first()).toContainText('$2.50000');
  await page.getByText('Подготовить задачу').click();
  expect(approved).toBe(false);
  await page.getByLabel('Описание задачи для').fill('Проверить пустую корзину');
  await page.getByText('Утвердить и поставить в очередь').click();
  await expect(page.getByText('developer/cart')).toBeVisible();
  expect(approved).toBe(true);
  await expect(page.locator('input[type=file]')).toBeHidden();
  await page.evaluate(() => window.scrollTo(0,0));
  await page.screenshot({path:testInfo.outputPath('workspace.png'),fullPage:true});
  await page.setViewportSize({width:390,height:844});
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByLabel('Проект',{exact:true}).selectOption('b');
  await expect(page.getByText('Добавить тест для корзины')).toHaveCount(0);
});
