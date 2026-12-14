import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { provideRouter } from '@angular/router';
import { SessionService } from '../services/session.service';
import { OperationTaskDiagnosticDto, TaskSummaryDto } from '../models/human-api.dto';
import { operationsSnapshot, operatorSession } from '../testing/human-api.fixtures';
import { OperationsPageComponent, buildOperationsAttention, operationLabel } from './operations-page.component';

const waitingTask = (id: string, updatedAt: string): TaskSummaryDto => ({
  id,
  title: id,
  status: 'awaiting_human',
  updatedAt,
});

const questionDiagnostic = (
  task: TaskSummaryDto,
  createdAt: string,
): OperationTaskDiagnosticDto => ({
  taskId: task.id,
  latestQuestion: { id: `question-${task.id}`, createdAt },
  failedAgentRuns: 0,
  repeatedValidationFailures: 0,
  recentEvents: [],
  updatedAt: task.updatedAt,
});

describe('buildOperationsAttention', () => {
  it('deduplicates actionable repeats and keeps recovered tasks in history', () => {
    const failed = operationsSnapshot.failedTasks[0];
    const waiting = operationsSnapshot.waitingForHuman[0];
    const blocked = { ...failed, id: 'blocked-task', status: 'blocked' as const };
    const recovered = { ...failed, id: 'recovered-task', status: 'ready' as const };
    const completed = { ...failed, id: 'completed-task', status: 'done' as const };
    const result = buildOperationsAttention(
      { ...operationsSnapshot, repeatedFailures: [failed, waiting, blocked, recovered, completed, completed] },
      new Map(),
    );

    expect(result.rows.map(({ task }) => task.id)).toEqual([waiting.id, blocked.id, failed.id]);
    expect(result.rows.every(({ repeated }) => repeated)).toBeTrue();
    expect(result.history.map(({ id }) => id)).toEqual([completed.id, recovered.id]);
  });

  it('orders by the first open question, falling back to the latest question or a marked estimate', () => {
    const oldest = waitingTask('oldest-question', '2026-04-29T07:55:00Z');
    const recent = waitingTask('recent-question', '2026-04-29T07:05:00Z');
    const fallback = waitingTask('fallback-question', '2026-04-29T07:20:00Z');
    const unknown = waitingTask('unknown-question', '');
    const oldestQuestionAt = '2026-04-29T07:10:00Z';
    const diagnostics = new Map([
      [oldest.id, {
        ...questionDiagnostic(oldest, '2026-04-29T07:40:00Z'),
        waitingSince: oldestQuestionAt,
      }],
      [recent.id, {
        ...questionDiagnostic(recent, '2026-04-29T07:30:00Z'),
        waitingSince: 'invalid',
      }],
      [fallback.id, questionDiagnostic(fallback, 'invalid')],
    ]);
    const result = buildOperationsAttention(
      {
        ...operationsSnapshot,
        waitingForHuman: [recent, unknown, fallback, oldest],
        failedTasks: [],
        repeatedFailures: [],
      },
      diagnostics,
    );

    expect(result.rows.map(({ task }) => task.id)).toEqual([oldest.id, fallback.id, recent.id, unknown.id]);
    expect(result.rows.map(({ waitingAgeIsApproximate }) => waitingAgeIsApproximate)).toEqual([false, true, false, true]);
    expect(result.rows[0].waitingSince).toBe(Date.parse(oldestQuestionAt));
    expect(result.rows[1].waitingSince).toBe(Date.parse(fallback.updatedAt));
    expect(result.rows[3].waitingSince).toBeUndefined();
  });
});

describe('Operations overview', () => {
  it('explains common worker states and stages while preserving unknown identifiers', () => {
    expect(operationLabel('processing')).toBe('В работе');
    expect(operationLabel('implementation')).toBe('Реализация');
    expect(operationLabel('custom_gate')).toBe('custom_gate');
    expect(operationLabel()).toBe('Нет данных');
  });

  it('requires a reason and retries only the task state shown to the operator', async () => {
    await TestBed.configureTestingModule({
      imports: [OperationsPageComponent],
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([]), provideNoopAnimations()],
    }).compileComponents();
    const http = TestBed.inject(HttpTestingController);
    TestBed.inject(SessionService).load();
    http.expectOne('/api/session').flush(operatorSession);
    const fixture = TestBed.createComponent(OperationsPageComponent);
    fixture.detectChanges();
    http.expectOne('/api/operations').flush(operationsSnapshot);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.textContent).toContain('Use v1 or v2?');
    root.querySelector<HTMLButtonElement>('[data-testid="operation-retry-failed-task"]')!.click();
    fixture.detectChanges();

    const reason = root.querySelector<HTMLTextAreaElement>('[data-testid="operation-reason"]')!;
    const submit = root.querySelector<HTMLButtonElement>('[data-testid="operation-confirm"]')!;
    reason.value = '   ';
    reason.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(submit.disabled).toBeTrue();
    reason.value = '  Исправлена проверка  ';
    reason.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    submit.click();
    const command = http.expectOne('/api/tasks/failed-task/commands/retry');
    expect(command.request.body).toEqual({ reason: 'Исправлена проверка', expectedStatus: 'failed' });
    command.flush({ error: 'Статус изменился' }, { status: 409, statusText: 'Conflict' });
    fixture.detectChanges();
    expect(root.textContent).toContain('Статус изменился');
    expect(reason.value.trim()).toBe('Исправлена проверка');
    http.verify();
  });
});
