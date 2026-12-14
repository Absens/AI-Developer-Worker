# CI: автоматические проверки перед слиянием

[Конфигурация GitHub Actions](../.github/workflows/ci.yml) задаёт четыре независимые проверки и итоговый статус `CI required`.

## Что запускается

| Job | Проверки |
| --- | --- |
| `Backend` | Node.js 22, `npm ci`, `npm run typecheck`, `npm test`, `npm run build` |
| `Angular` | `npm ci` в корне и `npm --prefix web ci`, ChromeHeadless, Angular typecheck/unit tests/build |
| `Browser E2E` | Оба lockfile, Chromium с системными зависимостями, production build Angular и Playwright против существующего mock API |
| `PostgreSQL integration` | Одноразовый PostgreSQL 16, миграции, конкурентные claims/leases и переподключение через `npm run test:postgres` |
| **`CI required`** | Успешен, только когда все четыре job завершились с `success` |

`npm test` уже включает `tests/worker.smoke.test.ts` и Telegram smoke; отдельный повтор того же smoke-набора не нужен. Браузерные тесты используют `web/e2e/mock-console-server.mjs`, а не production API. PostgreSQL-тесты используют настоящую одноразовую БД, но CI не проверяет реальную авторизацию Codex, живой GitLab/Yandex или production PostgreSQL и не заменяет эксплуатационный preflight. Подробности и локальный запуск: [PostgreSQL integration tests](POSTGRES_INTEGRATION_TESTS.md).

Результаты `failure`, `cancelled`, `skipped`, отсутствующий job или некорректный JSON не считаются успехом. Контракт workflow, все 256 комбинаций четырёх зависимостей и некорректные результаты проверяются в [`tests/ciWorkflow.test.ts`](../tests/ciWorkflow.test.ts). PostgreSQL wiring дополнительно проверяется в [`tests/postgresCiContract.test.ts`](../tests/postgresCiContract.test.ts).

## Когда запускается

- Открытие/обновление PR в `main` (включая draft).
- Push в `main`, включая результат merge.
- `merge_group` для совместимости с merge queue.
- Ручной `workflow_dispatch`, после появления workflow в default branch.

Path-фильтров нет: документационный PR также получает обязательный статус, иначе protection может ожидать никогда не запустившуюся проверку. Устаревший прогон того же PR/event/ref отменяется; новый проверяет текущую ревизию.

## Окружение и безопасность

GitHub-hosted `ubuntu-24.04`, Node.js 22. Только `contents: read`, `persist-credentials: false`; actions закреплены полным SHA. У завершающего job нет разрешений и нет checkout. Не используются `pull_request_target`, production secrets, запуск воркера или обращения к платным моделям. Для PR из fork могут потребоваться обычные разрешения запуска Actions со стороны владельца.

Перед общим прогоном Backend находит Chrome для приёмки и запускает проверки изоляции отдельно с `WORKER_TEST_BUBBLEWRAP=1`. Если на одноразовом исполнителе Ubuntu 24.04 AppArmor ограничивает создание пользовательских пространств имён, шаг загружает временный профиль с разрешением `userns` для `/usr/bin/bwrap`. В конце шага профиль выгружается. Системное ограничение в целом остаётся включённым. Команды проекта по-прежнему запускаются в изолированном окружении без доступа к сети. Этот шаг применяется только в GitHub Actions.

PostgreSQL service создаётся только для своего job, имеет отдельную тестовую базу и демонстрационные credentials. Прежде чем запускать интеграционные тесты, Actions проверяет `pg_isready`. Каждый тест использует отдельную случайную схему. Отсутствие БД или пропуск dedicated tests считается ошибкой.

Время каждого задания ограничено. GitHub Actions кэширует скачанные пакеты npm. Зависимости устанавливаются заново по корневому и клиентскому lockfile.

## Диагностика сбоя

В Actions откройте CI и шаг, который завершился ошибкой. `CI required` выводит состояния всех четырёх зависимостей. После прогона E2E, если он не отменён и есть файлы, сохраняется артефакт `browser-e2e-<run_id>-<run_attempt>` с HTML-отчётом, trace и скриншотами из `web/playwright-report/` и `web/test-results/`. Срок хранения — 7 дней; скрытые файлы и весь checkout не загружаются.

При падении проверки исправляйте причину; не добавляйте `continue-on-error`, `|| true` или исключения тестов ради зелёного статуса. Отсутствие Chrome, невозможность загрузить Chromium или недоступность тестовой PostgreSQL — ошибки окружения, а не причины пропускать тесты.

### Если упала браузерная проверка

| Где видна ошибка | Что проверить |
| --- | --- |
| `Backend` → `tests/worker.smoke.test.ts` | Для сценариев Visual QA и функционального QA нужен Chrome или Chromium. Проверьте путь `VISUAL_QA_CHROMIUM_PATH` и последовательность результатов проверок в журнале. Без браузера эти сценарии не включаются в локальный набор |
| `Angular` → `ChromeHeadless` | Проверьте `CHROME_BIN` и доступность браузера для Karma |
| `Browser E2E` | Проверьте установку Chromium для версии Playwright из `web/package-lock.json`. В артефакте откройте отчёт, затем снимок и trace проблемного сценария |

Чтобы отдельно воспроизвести визуальную проверку воркера в Linux, укажите фактический путь к установленному браузеру. Убедитесь, что в отчёте выполнен выбранный тест.

```bash
VISUAL_QA_CHROMIUM_PATH=/usr/bin/chromium npm test -- tests/worker.smoke.test.ts -t "processes a visual-qa task end-to-end"
```

## Как включить защиту main

**Workflow не активирует защиту ветки автоматически.** Изменение settings требует администратора; токен рабочего CI специально не получает таких полномочий.

После первого успешного прогона:

1. Settings → Rules → Rulesets: создайте активное правило для `refs/heads/main` (или эквивалентное Branch protection).
2. Включите **Require a pull request before merging** и **Require status checks to pass**.
3. Добавьте точное имя проверки **`CI required`**, источник — GitHub Actions. Не переименовывайте его без синхронного обновления ruleset. PostgreSQL теперь входит в его зависимости; отдельное имя в ruleset не требуется.
4. Включите **Require branches to be up to date before merging**, запрет force-push и удаления `main`. Проверьте bypass-список: обход правил не должен быть случайно доступен всем.
5. Обязательное одобрение reviewer включайте только при наличии второго участника. Для единственного владельца обязательный чужой approval заблокирует его собственные PR.

Проверьте на тестовом PR: красный `CI required` блокирует merge; после исправления и зелёного прогона merge разрешён. Если проверка ещё не появилась в списке, дождитесь первого завершённого run, а не создавайте правило с другим именем.

## Локальное воспроизведение

Используйте Node.js 22.12+ в ветке 22, как в CI. Из корня репозитория проверьте сервер.

```bash
npm ci
npm run typecheck
npm test
npm run build
```

Для PostgreSQL запустите отдельный контейнер и явно задайте тестовый URL по [инструкции](POSTGRES_INTEGRATION_TESTS.md), затем `npm run test:postgres`. Обычный `npm test` не заменяет эту проверку.

После установки зависимостей в корне проверьте [веб-консоль](../web/README.md).

```bash
npm --prefix web ci
npm run web:typecheck
npm run web:test
npm run web:build
```

Для браузерных тестов установите Chromium из версии Playwright, закреплённой в `web/package-lock.json`. Выполните команды из корня проекта.

```bash
(cd web && npx --no-install playwright install --with-deps chromium)
npm --prefix web run e2e -- --reporter=list,html --forbid-only
```

Для проверки только конфигурации CI выполните команду ниже.

```bash
npm test -- tests/ciWorkflow.test.ts tests/postgresCiContract.test.ts tests/postgresTestRunner.test.ts
```

CI проверяет сам AI Developer Worker. Для проверок изменений в подключённых проектах используйте [политику валидации](VALIDATION_POLICY.md) и [настройку окружения](EXECUTION_ENVIRONMENT.md).

## Источники

[GitHub: required status checks](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks), [GitHub: PostgreSQL service containers](https://docs.github.com/en/actions/tutorials/use-containerized-services/create-postgresql-service-containers), [Playwright CI](https://playwright.dev/docs/ci-intro). Контроль зависимых job использует `always()` + проверку каждого `needs.*.result`.
