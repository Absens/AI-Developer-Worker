import { CommonModule, DOCUMENT } from '@angular/common';
import { Component, Injector, OnInit, afterNextRender, inject, signal } from '@angular/core';
import { FormControl, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Params, RouterLink } from '@angular/router';
import { MessageService } from 'primeng/api';
import { ButtonModule } from 'primeng/button';
import { DialogModule } from 'primeng/dialog';
import { MessageModule } from 'primeng/message';
import { ProgressSpinnerModule } from 'primeng/progressspinner';
import { TagModule } from 'primeng/tag';
import { TextareaModule } from 'primeng/textarea';
import { Observable } from 'rxjs';

import {
  ProjectGoalAuditEventDto,
  ProjectGoalCommandResponseDto,
  ProjectGoalDetailResponseDto,
  ProjectGoalDto,
  ProjectGoalProposeTasksResponseDto,
} from '../models/human-api.dto';
import { ProjectGoalService } from '../services/project-goal.service';
import { RepositoryDirectoryService } from '../services/repository-directory.service';
import { SessionService } from '../services/session.service';
import { planningLabel } from '../utils/planning-labels';
import {
  canUseCapability,
  formatDate,
  projectGoalPriorityLabel,
  projectGoalPrioritySeverity,
  projectGoalRiskLabel,
  projectGoalRiskSeverity,
  projectGoalStatusLabel,
  projectGoalStatusSeverity,
  statusLabel,
  statusSeverity,
  truncate,
} from '../utils/task-ui';

type ReasonAction = 'reject' | 'stale';

@Component({
  selector: 'app-goal-detail-page',
  imports: [
    ButtonModule,
    CommonModule,
    DialogModule,
    MessageModule,
    ProgressSpinnerModule,
    ReactiveFormsModule,
    RouterLink,
    TagModule,
    TextareaModule,
  ],
  template: `
    <section class="page goal-detail-page" data-testid="goal-detail-page">
      <header class="page__header goal-header">
        <div class="goal-heading">
          <a
            id="goal-return-link"
            [routerLink]="fromProposals() ? '/proposals' : '/goals'"
            [queryParams]="backParams()"
            [attr.data-testid]="fromProposals() ? 'goal-back-to-proposals' : 'goal-back-to-goals'"
            class="muted-link"
          ><i class="pi pi-arrow-left" aria-hidden="true"></i> {{ fromProposals() ? 'К предложениям' : 'К целям' }}</a>
          <h1>{{ detail()?.goal?.title || 'Цель проекта' }}</h1>
          @if (goal(); as currentGoal) {
            <div class="tag-row">
              <p-tag [value]="goalStatusLabel(currentGoal.status)" [severity]="goalStatusSeverity(currentGoal.status)" />
              <p-tag [value]="'Приоритет: ' + priorityLabel(currentGoal.priority)" [severity]="prioritySeverity(currentGoal.priority)" />
              <p-tag [value]="'Риск: ' + riskLabel(currentGoal.riskLevel)" [severity]="riskSeverity(currentGoal.riskLevel)" />
              <p-tag [value]="directory.repoLabel(currentGoal.repositoryName)" severity="secondary" />
            </div>
          }
        </div>

      </header>

      @if (notice(); as message) {
        <p-message severity="success" [text]="message" />
      }

      @if (error(); as message) {
        <p-message severity="error" [text]="message" />
      }

      @if (loading()) {
        <div class="loading-row" aria-live="polite">
          <p-progressSpinner ariaLabel="Загрузка цели" />
          <span>Загрузка цели</span>
        </div>
      } @else if (detail(); as currentDetail) {
        @let currentGoal = currentDetail.goal;
        <section class="surface goal-lifecycle">
          <div class="goal-next">
            <h2>Состояние цели</h2>
            <p><strong>Следующий шаг · </strong>{{ nextStepText(currentGoal) }}</p>
            @if (currentGoal.rejectionReason) {
              <p><strong>Причина отклонения · </strong>{{ currentGoal.rejectionReason }}</p>
            }
            @if (currentGoal.staleReason) {
              <p><strong>Причина устаревания · </strong>{{ currentGoal.staleReason }}</p>
            }
          </div>
          <div class="action-bar goal-actions">
            @if (canApprove(currentGoal)) {
              <button
                pButton
                type="button"
                data-testid="goal-approve"
                icon="pi pi-check"
                label="Одобрить"
                [disabled]="submitting()"
                (click)="approve()"
              ></button>
              <button
                pButton
                type="button"
                data-testid="goal-reject"
                icon="pi pi-times"
                label="Отклонить"
                severity="danger"
                [outlined]="true"
                [disabled]="submitting()"
                (click)="openReasonDialog('reject')"
              ></button>
            }
            @if (canProposeTasks(currentGoal)) {
              <button
                pButton
                type="button"
                data-testid="goal-propose-tasks"
                icon="pi pi-verified"
                label="Предложить задачи"
                [severity]="canComplete(currentGoal) ? 'secondary' : 'primary'"
                [disabled]="submitting()"
                (click)="proposeTasks()"
              ></button>
            }
            @if (canComplete(currentGoal)) {
              <button
                pButton
                type="button"
                data-testid="goal-complete"
                icon="pi pi-flag-fill"
                label="Завершить цель"
                [disabled]="submitting()"
                (click)="complete()"
              ></button>
            }
            @if (canMarkStale(currentGoal)) {
              <button
                pButton
                type="button"
                data-testid="goal-stale"
                icon="pi pi-clock"
                label="Пометить устаревшей"
                severity="secondary"
                [disabled]="submitting()"
                (click)="openReasonDialog('stale')"
              ></button>
            }
          </div>
        </section>

        <div class="detail-grid goal-detail-grid">
          <article class="surface workflow-detail">
            <section class="detail-section">
              <h2>Проблема</h2>
              <p>{{ currentDetail.goal.problemStatement }}</p>
            </section>

            <section class="detail-section">
              <h2>Ожидаемый результат</h2>
              <p>{{ currentDetail.goal.desiredOutcome }}</p>
            </section>

            <section class="detail-section">
              <h2>Метрики успеха</h2>
              @if (currentDetail.goal.successMetrics.length) {
                <ul class="compact-list">
                  @for (metric of currentDetail.goal.successMetrics; track metric) {
                    <li>{{ metric }}</li>
                  }
                </ul>
              } @else {
                <p>Метрики не указаны.</p>
              }
            </section>

            <section class="detail-section">
              <h2>Доказательства</h2>
              @if (currentDetail.goal.evidenceRefs.length) {
                <div class="evidence-list">
                  @for (evidence of currentDetail.goal.evidenceRefs; track evidence.kind + evidence.ref) {
                    <div class="evidence-item">
                      <strong>{{ planningLabel(evidence.kind) }}</strong>
                      <span>{{ evidence.ref }}</span>
                      @if (evidence.summary) {
                        <p>{{ truncate(evidence.summary, 260) }}</p>
                      }
                    </div>
                  }
                </div>
              } @else {
                <p>Доказательства не указаны.</p>
              }
            </section>

            <section class="detail-section">
              <h2>Черновики задач</h2>
              @if (currentDetail.goal.suggestedTaskProposals.length) {
                <div class="draft-list">
                  @for (draft of currentDetail.goal.suggestedTaskProposals; track draft.title) {
                    <article class="summary-block">
                      <h3>{{ draft.title }}</h3>
                      <p>{{ draft.description }}</p>
                      <div class="tag-row">
                        <p-tag [value]="planningLabel(draft.taskType)" severity="secondary" />
                        @if (draft.expectedBlastRadius) {
                          <p-tag [value]="draft.expectedBlastRadius" severity="secondary" />
                        }
                      </div>
                      @if (draft.acceptanceCriteria.length) {
                        <ul class="compact-list">
                          @for (criterion of draft.acceptanceCriteria; track criterion) {
                            <li>{{ criterion }}</li>
                          }
                        </ul>
                      }
                    </article>
                  }
                </div>
              } @else {
                <p>Черновики задач не предложены.</p>
              }
            </section>
          </article>

          <aside class="surface workflow-detail">
            <section class="detail-section">
              <h2>Связанные задачи</h2>
              @if (canReadTasks() && (currentDetail.taskLinks.length || currentDetail.linkedTasks.length)) {
                <a class="proposals-link" routerLink="/proposals" [queryParams]="proposalParams(currentDetail)"
                  data-testid="goal-review-proposals">К предложениям проекта <i class="pi pi-arrow-right" aria-hidden="true"></i></a>
              }
              @if (currentDetail.linkedTasks.length) {
                <div class="linked-list">
                  @for (task of currentDetail.linkedTasks; track task.id) {
                    <a [id]="'goal-task-' + task.id" [routerLink]="['/', task.id]" [queryParams]="taskContext()" class="linked-row">
                      <span>{{ task.title }}</span>
                      <p-tag [value]="statusLabel(task.status)" [severity]="taskStatusSeverity(task.status)" />
                    </a>
                  }
                </div>
              } @else if (currentDetail.taskLinks.length) {
                <div class="linked-list">
                  @for (link of currentDetail.taskLinks; track link.id) {
                    <a [id]="'goal-task-' + link.taskId" [routerLink]="['/', link.taskId]" [queryParams]="taskContext()" class="linked-row">
                      <span>{{ link.taskId }}</span>
                      <p-tag [value]="planningLabel(link.linkType)" severity="secondary" />
                    </a>
                  }
                </div>
              } @else {
                <p class="muted">{{ currentGoal.status === 'proposed'
                  ? 'Задачи можно будет предложить после одобрения цели.' : 'Пока нет связанных задач.' }}</p>
              }
            </section>

            @if (canRunProjectManager()) {
              <section class="detail-section project-tools">
                <h2>Планирование проекта</h2>
                <p class="muted">Анализ и перепланирование охватывают весь репозиторий.</p>
                <div class="action-bar">
                  <button
                    pButton
                    type="button"
                    data-testid="goal-run-analysis"
                    icon="pi pi-sitemap"
                    label="Запустить анализ"
                    severity="secondary"
                    [disabled]="submitting()"
                    (click)="runAnalysis()"
                  ></button>
                  <button
                    pButton
                    type="button"
                    data-testid="goal-run-replan"
                    icon="pi pi-refresh"
                    label="Перепланировать проект"
                    severity="secondary"
                    [disabled]="submitting()"
                    (click)="openReplanDialog()"
                  ></button>
                </div>
              </section>
            }

            <section class="detail-section">
              <h2>Аудит цели</h2>
              @if (currentDetail.auditEvents.length) {
                <ol class="timeline-list">
                  @for (event of currentDetail.auditEvents; track event.id) {
                    <li class="timeline-item">
                      <strong>{{ auditEventLabel(event.kind) }}</strong>
                      @if (event.message) {
                        <p>{{ event.message }}</p>
                      }
                      @if (isReplanClassified(event)) {
                        @let decision = auditPayloadValue(event, 'decision');
                        <p>{{ planningLabel(decision) }}
                          @if (decision && decision !== planningLabel(decision)) { <small class="muted">({{ decision }})</small> }
                        </p>
                        <p>Обоснование: {{ auditPayloadValue(event, 'rationale') }}</p>
                      }
                      <span class="field-label">
                        {{ formatDate(event.createdAt) }}
                        @if (event.actor) {
                          · {{ event.actor.displayName || event.actor.id }}
                        }
                      </span>
                    </li>
                  }
                </ol>
              } @else {
                <p>История изменений пока пуста.</p>
              }
            </section>

            <details class="goal-metadata">
              <summary>Номера и даты</summary>
              <div class="field-grid">
                <div>
                  <span class="field-label">ID цели</span>
                  <span>{{ currentDetail.goal.id }}</span>
                </div>
                <div>
                  <span class="field-label">ID анализа</span>
                  <span>{{ currentDetail.goal.sourceAnalysisId }}</span>
                </div>
                <div>
                  <span class="field-label">ID запуска</span>
                  <span>{{ currentDetail.goal.sourceRunId || 'Не указан' }}</span>
                </div>
                <div>
                  <span class="field-label">Создано</span>
                  <span>{{ formatDate(currentDetail.goal.createdAt) }}</span>
                </div>
                <div>
                  <span class="field-label">Обновлено</span>
                  <span>{{ formatDate(currentDetail.goal.updatedAt) }}</span>
                </div>
              </div>
            </details>
          </aside>
        </div>
      } @else if (error()) {
        <div class="surface empty-state">
          <h2>Не удалось загрузить цель</h2>
          <button pButton type="button" label="Повторить" severity="secondary" icon="pi pi-refresh" (click)="load()"></button>
        </div>
      }
    </section>

    <p-dialog
      [header]="reasonDialogTitle()"
      [visible]="reasonDialogVisible()"
      (visibleChange)="reasonDialogVisible.set($event)"
      [modal]="true"
      [draggable]="false"
      closeAriaLabel="Закрыть"
      [style]="{ width: 'min(560px, 94vw)' }"
    >
      <div class="stack" data-testid="goal-reason-dialog">
        <label class="field">
          <span>Причина <strong aria-label="обязательно">*</strong></span>
          <textarea
            pTextarea
            data-testid="goal-reason"
            rows="4" required
            [formControl]="reasonControl"
            placeholder="Укажите причину"
          ></textarea>
        </label>
        <div class="action-bar action-bar--end">
          <button
            pButton
            type="button"
            data-testid="goal-reason-cancel"
            label="Отмена"
            severity="secondary"
            (click)="closeReasonDialog()"
          ></button>
          <button
            pButton
            type="button"
            data-testid="goal-reason-confirm"
            icon="pi pi-check"
            [label]="pendingReasonAction() === 'reject' ? 'Отклонить цель' : 'Пометить устаревшей'"
            [severity]="pendingReasonAction() === 'reject' ? 'danger' : 'primary'"
            [disabled]="submitting() || reasonControl.invalid"
            (click)="submitReasonAction()"
          ></button>
        </div>
      </div>
    </p-dialog>

    <p-dialog
      header="Перепланировать проект"
      [visible]="replanDialogVisible()"
      (visibleChange)="replanDialogVisible.set($event)"
      [modal]="true"
      [draggable]="false"
      closeAriaLabel="Закрыть"
      [style]="{ width: 'min(560px, 94vw)' }"
    >
      <div class="stack" data-testid="goal-replan-dialog">
        <p>Обновится план всего репозитория «{{ directory.repoLabel(goal()?.repositoryName) }}».</p>
        <label class="field">
          <span>Причина <strong aria-label="обязательно">*</strong></span>
          <textarea
            pTextarea
            data-testid="goal-replan-reason"
            rows="4" required
            [formControl]="replanReasonControl"
            placeholder="Укажите причину перепланирования"
          ></textarea>
        </label>
        <div class="action-bar action-bar--end">
          <button
            pButton
            type="button"
            data-testid="goal-replan-cancel"
            label="Отмена"
            severity="secondary"
            (click)="closeReplanDialog()"
          ></button>
          <button
            pButton
            type="button"
            data-testid="goal-replan-confirm"
            icon="pi pi-check"
            label="Перепланировать"
            [disabled]="submitting() || replanReasonControl.invalid"
            (click)="submitReplan()"
          ></button>
        </div>
      </div>
    </p-dialog>
  `,
  styles: [`
    .goal-header { grid-template-columns: minmax(0, 1fr); gap: 14px; }
    .goal-heading { display: grid; gap: 8px; overflow-wrap: anywhere; }
    .goal-heading a { color: var(--console-link); justify-self: start; }
    .goal-actions { justify-content: flex-start; }
    .goal-detail-grid {
      grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
      align-items: start;
    }
    .workflow-detail {
      display: grid;
      gap: 20px;
      min-width: 0;
      overflow-wrap: anywhere;
    }
    .workflow-detail p { margin: 0; }
    .workflow-detail .timeline-list { list-style: none; padding: 0; margin: 0; }
    .workflow-detail .linked-row > span { color: var(--console-link); font-weight: 650; }
    .workflow-detail .evidence-list { grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); }
    .goal-lifecycle { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
    .goal-next { flex: 1 1 300px; overflow-wrap: anywhere; min-width: 0; }
    .goal-next h2 { font-size: 1rem; margin: 0 0 4px; }
    .goal-next p { margin: 0; }
    .goal-next p + p { margin-top: 6px; }
    .goal-actions:empty { display: none; }
    .proposals-link { color: var(--console-link); text-decoration: none; font-weight: 600; justify-self: start; }
    .proposals-link:hover { text-decoration: underline; }
    .project-tools { border-block: 1px solid var(--console-border); padding-block: 16px; }
    .project-tools button { font-size: .875rem; }
    .goal-metadata {
      border-top: 1px solid var(--console-border);
      padding-top: 8px;
    }
    .goal-metadata summary {
      color: var(--console-link);
      cursor: pointer;
      min-height: 32px;
      align-content: center;
    }
    .goal-metadata .field-grid { margin-top: 8px; }

    @media (max-width: 640px) {
      .goal-lifecycle .action-bar, .project-tools .action-bar { width: 100%; }
      .goal-lifecycle button, .project-tools button { flex: 1 1 auto; min-height: 44px; }
      .goal-metadata summary { min-height: 44px; }
      .proposals-link { display: inline-flex; gap: 6px; align-items: center; min-height: 44px; }
    }
    @media (max-width: 1030px) {
      .goal-detail-grid { grid-template-columns: minmax(0, 1fr); }
    }
  `],
})
export class GoalDetailPageComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly goalsApi = inject(ProjectGoalService);
  private readonly session = inject(SessionService);
  private readonly messages = inject(MessageService);
  private readonly injector = inject(Injector);
  private readonly document = inject(DOCUMENT);
  protected readonly directory = inject(RepositoryDirectoryService);

  protected readonly planningLabel = planningLabel;
  protected readonly reasonControl = new FormControl<string>('', {
    nonNullable: true,
    validators: [Validators.required, Validators.pattern(/\S/)],
  });
  protected readonly replanReasonControl = new FormControl<string>('', {
    nonNullable: true,
    validators: [Validators.required, Validators.pattern(/\S/)],
  });
  protected readonly detail = signal<ProjectGoalDetailResponseDto | undefined>(undefined);
  protected readonly loading = signal(false);
  protected readonly submitting = signal(false);
  protected readonly error = signal<string | undefined>(undefined);
  protected readonly notice = signal<string | undefined>(undefined);
  protected readonly reasonDialogVisible = signal(false);
  protected readonly replanDialogVisible = signal(false);
  protected readonly pendingReasonAction = signal<ReasonAction | undefined>(undefined);

  private readonly goalId = this.route.snapshot.paramMap.get('goalId') ?? '';
  private pendingTaskFocus = this.route.snapshot.queryParamMap?.get('focusTask') ?? null;

  ngOnInit(): void {
    this.load();
  }

  protected goal(): ProjectGoalDto | undefined {
    return this.detail()?.goal;
  }

  protected fromProposals(): boolean {
    return this.route.snapshot.queryParamMap?.get('from') === 'proposals';
  }

  protected backParams(): Params {
    const id = this.fromProposals() ? this.route.snapshot.queryParamMap?.get('proposal') : this.goalId;
    return { ...this.listFilters(), ...(id ? { focus: id } : {}) };
  }

  protected canReadTasks(): boolean {
    return canUseCapability(this.session.session(), 'canReadTasks');
  }

  protected proposalParams(detail: ProjectGoalDetailResponseDto): Params {
    const pending = detail.linkedTasks.find(task => task.status === 'triage');
    return { repositoryName: detail.goal.repositoryName, ...(pending ? { focus: pending.id } : { supervisorStatus: 'all' }) };
  }

  protected taskContext(): Params {
    const params = this.route.snapshot.queryParamMap;
    const fromProposal = this.fromProposals() ? { from: 'proposals', proposal: params?.get('proposal') } : {};
    return { ...this.listFilters(), ...fromProposal, returnGoal: this.goalId };
  }

  private listFilters(): Params {
    const params = this.route.snapshot.queryParamMap;
    const repository = params?.get('repositoryName');
    const statusKey = this.fromProposals() ? 'supervisorStatus' : 'status';
    const status = params?.get(statusKey);
    return {
      ...(repository ? { repositoryName: repository } : {}),
      ...(status ? { [statusKey]: status } : {}),
    };
  }

  private restoreTaskFocus(): void {
    const id = this.pendingTaskFocus;
    if (!id) return;
    this.pendingTaskFocus = null;
    afterNextRender(() => {
      (this.document.getElementById('goal-task-' + id) ??
        this.document.getElementById('goal-return-link'))?.focus();
    }, { injector: this.injector });
  }

  protected load(): void {
    if (!this.goalId) {
      this.error.set('ID цели не указан.');
      return;
    }
    this.loading.set(true);
    this.error.set(undefined);
    this.goalsApi.get(this.goalId).subscribe({
      next: (detail) => {
        this.detail.set(detail);
        this.loading.set(false);
        this.restoreTaskFocus();
      },
      error: (error: unknown) => {
        this.detail.set(undefined);
        this.error.set(error instanceof Error ? error.message : String(error));
        this.loading.set(false);
        this.restoreTaskFocus();
      },
    });
  }

  protected approve(): void {
    this.runCommand('Цель одобрена.', this.goalsApi.approve(this.goalId));
  }

  protected proposeTasks(): void {
    this.runCommand('Предложения задач созданы.', this.goalsApi.proposeTasks(this.goalId));
  }

  protected complete(): void {
    this.runCommand('Цель завершена.', this.goalsApi.complete(this.goalId));
  }

  protected runAnalysis(): void {
    const repositoryName = this.goal()?.repositoryName;
    if (!repositoryName) {
      return;
    }
    this.runCommand('Анализ Project Manager запущен.', this.goalsApi.runAnalysis(repositoryName));
  }

  protected openReplanDialog(): void {
    this.replanReasonControl.reset('');
    this.replanDialogVisible.set(true);
    setTimeout(() => {
      document.querySelector<HTMLTextAreaElement>('[data-testid="goal-replan-reason"]')?.focus();
    });
  }

  protected submitReplan(): void {
    const repositoryName = this.goal()?.repositoryName;
    const reason = this.replanReasonControl.value.trim();
    if (!repositoryName || !reason) {
      this.replanReasonControl.markAsTouched();
      return;
    }

    this.runCommand('Перепланирование Project Manager запущено.', this.goalsApi.runReplan(repositoryName, reason), () => {
      this.closeReplanDialog();
    });
  }

  protected closeReplanDialog(): void {
    this.replanDialogVisible.set(false);
    this.replanReasonControl.reset('');
  }

  protected openReasonDialog(action: ReasonAction): void {
    this.pendingReasonAction.set(action);
    this.reasonControl.reset('');
    this.reasonDialogVisible.set(true);
    setTimeout(() => {
      document.querySelector<HTMLTextAreaElement>('[data-testid="goal-reason"]')?.focus();
    });
  }

  protected submitReasonAction(): void {
    const action = this.pendingReasonAction();
    const reason = this.reasonControl.value.trim();
    if (!action || !reason) {
      this.reasonControl.markAsTouched();
      return;
    }

    const request =
      action === 'reject'
        ? this.goalsApi.reject(this.goalId, reason)
        : this.goalsApi.markStale(this.goalId, reason);
    this.runCommand(action === 'reject' ? 'Цель отклонена.' : 'Цель помечена устаревшей.', request, () => {
      this.closeReasonDialog();
    });
  }

  protected closeReasonDialog(): void {
    this.reasonDialogVisible.set(false);
    this.pendingReasonAction.set(undefined);
    this.reasonControl.reset('');
  }

  protected canApprove(goal: ProjectGoalDto): boolean {
    return goal.status === 'proposed' && canUseCapability(this.session.session(), 'canApproveProjectGoals');
  }

  protected canProposeTasks(goal: ProjectGoalDto): boolean {
    return (
      (goal.status === 'approved' || goal.status === 'active') &&
      canUseCapability(this.session.session(), 'canProposeProjectGoalTasks')
    );
  }

  protected canComplete(goal: ProjectGoalDto): boolean {
    return goal.status === 'active' && canUseCapability(this.session.session(), 'canCompleteProjectGoals');
  }

  protected canMarkStale(goal: ProjectGoalDto): boolean {
    return (
      !['completed', 'rejected', 'stale'].includes(goal.status) &&
      canUseCapability(this.session.session(), 'canMarkProjectGoalsStale')
    );
  }

  protected canRunProjectManager(): boolean {
    return canUseCapability(this.session.session(), 'canRunProjectManager');
  }

  protected reasonDialogTitle(): string {
    return this.pendingReasonAction() === 'reject' ? 'Отклонить цель' : 'Пометить цель устаревшей';
  }

  protected goalStatusLabel(status: string): string {
    return projectGoalStatusLabel(status);
  }

  protected goalStatusSeverity(status: string): 'success' | 'info' | 'warn' | 'danger' | 'secondary' {
    return projectGoalStatusSeverity(status);
  }

  protected priorityLabel(priority: string): string {
    return projectGoalPriorityLabel(priority);
  }

  protected prioritySeverity(priority: string): 'success' | 'info' | 'warn' | 'danger' | 'secondary' {
    return projectGoalPrioritySeverity(priority);
  }

  protected riskLabel(riskLevel: string): string {
    return projectGoalRiskLabel(riskLevel);
  }

  protected riskSeverity(riskLevel: string): 'success' | 'info' | 'warn' | 'danger' | 'secondary' {
    return projectGoalRiskSeverity(riskLevel);
  }

  protected statusLabel(status: string): string {
    return statusLabel(status);
  }

  protected taskStatusSeverity(status: string): 'success' | 'info' | 'warn' | 'danger' | 'secondary' | 'contrast' {
    return statusSeverity(status);
  }

  protected formatDate(value: string | undefined): string {
    return formatDate(value);
  }

  protected truncate(value: string | undefined, max?: number): string {
    return truncate(value, max);
  }

  protected isReplanClassified(event: ProjectGoalAuditEventDto): boolean {
    return event.kind === 'project_goal_replan_classified';
  }

  protected auditPayloadValue(event: ProjectGoalAuditEventDto, key: 'decision' | 'rationale'): string {
    const value = event.payload?.[key];
    return typeof value === 'string' ? value : '';
  }

  protected nextStepText(goal: ProjectGoalDto): string {
    if (goal.status === 'proposed') {
      return this.canApprove(goal)
        ? 'Одобрить или отклонить цель. До запуска задач их нужно будет согласовать отдельно.'
        : 'Ожидается решение по цели. Проверьте ожидаемый результат и метрики.';
    }
    if (goal.status === 'approved') {
      return this.canProposeTasks(goal)
        ? 'Создайте предложения из черновиков. Каждую задачу нужно будет одобрить отдельно.'
        : 'Цель одобрена. Оператор может предложить задачи для её выполнения.';
    }
    if (goal.status === 'active') {
      if (this.detail()?.linkedTasks.some(task => task.status === 'triage')) {
        return 'Откройте предложения проекта и проверьте задачи, ожидающие решения.';
      }
      return this.canComplete(goal)
        ? 'Проверьте связанные задачи и завершите цель, когда достигнут ожидаемый результат.'
        : 'Сверьте результаты связанных задач с метриками успеха.';
    }
    if (goal.status === 'completed') {
      return 'Цель завершена. Используйте аудит и связанные задачи как историю исполнения.';
    }
    if (goal.status === 'rejected') {
      return 'Цель отклонена. Причина отклонения зафиксирована ниже.';
    }
    if (goal.status === 'stale') {
      return this.canRunProjectManager() ? 'Запустите новый анализ, если нужен обновлённый план.' : 'Цель больше не входит в текущий план.';
    }
    return 'Проверьте состояние цели и выберите доступное действие.';
  }

  protected auditEventLabel(kind: string): string {
    const labels: Record<string, string> = {
      project_goal_created: 'Цель предложена',
      goal_proposed: 'Цель предложена',
      project_goal_approved: 'Цель одобрена',
      goal_approved: 'Цель одобрена',
      project_goal_activated: 'Цель активирована',
      tasks_proposed: 'Задачи предложены',
      project_goal_completed: 'Цель завершена',
      goal_completed: 'Цель завершена',
      project_goal_rejected: 'Цель отклонена',
      goal_rejected: 'Цель отклонена',
      project_goal_stale: 'Цель устарела',
      goal_marked_stale: 'Цель устарела',
      project_goal_replan_classified: 'Перепланирование классифицировано',
    };
    return labels[kind] ?? statusLabel(kind);
  }

  private runCommand(
    successMessage: string,
    request: Observable<ProjectGoalCommandResponseDto | ProjectGoalProposeTasksResponseDto | unknown>,
    beforeRefresh?: () => void,
  ): void {
    this.submitting.set(true);
    this.error.set(undefined);
    request.subscribe({
      next: () => {
        beforeRefresh?.();
        this.notice.set(successMessage);
        this.messages.add({ severity: 'success', summary: successMessage });
        this.submitting.set(false);
        this.load();
      },
      error: (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.error.set(message);
        this.messages.add({ severity: 'error', summary: 'Действие не выполнено', detail: message });
        this.submitting.set(false);
      },
    });
  }
}
