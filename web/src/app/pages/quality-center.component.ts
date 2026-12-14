import { Component, computed, DestroyRef, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { Subscription } from 'rxjs';
import { QualityPreviewComponent } from '../components/quality-preview.component';
import { PremergeVersion, QualityState, Report, Summary } from '../models/quality.dto';
import { ApiClient } from '../services/api-client.service';
import { RepositoryDirectoryService } from '../services/repository-directory.service';
import { SessionService } from '../services/session.service';
import { canUseCapability, formatDate, projectGoalRiskLabel, statusLabel, TASK_STATUSES } from '../utils/task-ui';

type Decision = 'accept' | 'approve' | 'rework';
type Rate = { input: number | null; cached: number | null; output: number | null };

const stateLabels: Record<QualityState, string> = {
  ready: 'К приёмке',
  blocked: 'Есть препятствия',
  attention: 'Нужно проверить',
  pending: 'Ожидаем результат',
  accepted: 'Принято',
};

@Component({
  selector: 'app-quality-center',
  imports: [FormsModule, RouterLink, QualityPreviewComponent],
  templateUrl: './quality-center.component.html',
  styleUrl: './quality-center.component.scss',
})
export class QualityCenterComponent {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly session = inject(SessionService);
  private readonly api = inject(ApiClient);
  private readonly destroy = inject(DestroyRef);
  private current?: Subscription;
  private post?: Subscription;

  readonly directory = inject(RepositoryDirectoryService);
  readonly canRead = computed(() => canUseCapability(this.session.session(), 'canReadTasks'));
  readonly canPreview = computed(() => {
    const service = this.session.session()?.user?.service;
    return this.canRead() && service !== 'agent' && service !== 'anonymous';
  });
  readonly canDecide = computed(() => this.canPreview() && canUseCapability(this.session.session(), 'canAcceptTask'));
  readonly id = signal('');
  readonly repository = signal('');
  readonly status = signal('');
  readonly state = signal('');
  readonly premergeOnly = signal(false);
  readonly list = signal<{ tasks: Summary[]; limited: boolean } | null>(null);
  readonly report = signal<Report | null>(null);
  readonly loading = signal(false);
  readonly sending = signal(false);
  readonly error = signal('');
  readonly feedback = signal('');
  readonly decision = signal<Decision | null>(null);
  reason = '';

  readonly premerge = computed(() => {
    const task = this.report();
    return task?.status === 'review' ? task.premerge : undefined;
  });
  readonly version = computed<PremergeVersion | undefined>(() => {
    const task = this.report();
    const mr = this.premerge();
    if (!task || !mr) return undefined;
    return {
      expectedRevisionNumber: task.revision, expectedUpdatedAt: task.updatedAt,
      expectedCommit: mr.commit, expectedValidationId: mr.validationId, expectedMergeRequestIid: mr.iid,
    };
  });
  readonly confirmed = signal<string[]>([]);
  readonly previewExpired = signal(false);
  readonly manual = computed(() => this.premerge()?.criteria.filter(c => c.status === 'manual') ?? []);
  readonly missing = computed(() => this.manual().filter(c => !this.confirmed().includes(c.id)).length);
  readonly eligible = computed(() => {
    const mr = this.premerge();
    return !!mr?.canApprove && !mr.approved && !mr.released && mr.criteria.length > 0 &&
      (!mr.preview || (mr.preview.available && Date.parse(mr.preview.expiresAt) > Date.now() && !this.previewExpired())) &&
      !mr.criteria.some(c => c.status === 'failed');
  });
  readonly canRework = computed(() => this.premerge()?.canRework ?? this.report()?.canRework ?? false);
  readonly canAccept = computed(() => this.report()?.status === 'human_testing' && !!this.report()?.canAccept);
  readonly decisionsAvailable = computed(() => this.eligible() || this.canRework() || this.canAccept());

  readonly statusLabel = statusLabel;
  readonly statuses = TASK_STATUSES;
  readonly stateLabels = stateLabels;
  readonly checkLabels = {
    passed: 'Пройдено', failed: 'Ошибка', skipped: 'Пропущено', warning: 'Замечание',
    not_applicable: 'Не применимо', unverified: 'Нет подтверждения',
  };
  readonly riskLabel = projectGoalRiskLabel;
  readonly date = formatDate;
  readonly number = new Intl.NumberFormat('ru-RU').format;
  readonly usd = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'USD', maximumFractionDigits: 5 }).format;
  readonly query = computed(() => ({
    repository: this.repository() || undefined, status: this.status() || undefined, state: this.state() || undefined,
    stage: this.premergeOnly() ? 'premerge' : undefined,
  }));
  readonly filtered = computed(() => (this.list()?.tasks ?? []).filter(t =>
    (!this.status() || t.status === this.status()) && (!this.premergeOnly() || t.premergePending)));
  readonly cards = computed(() => (Object.keys(stateLabels) as QualityState[]).map(state => ({
    state, count: this.filtered().filter(t => t.state === state).length,
  })));
  readonly tasks = computed(() => this.filtered()
    .filter(t => !this.state() || t.state === this.state())
    .sort((a, b) => Number(b.premergePending || b.status === 'human_testing') - Number(a.premergePending || a.status === 'human_testing')));
  readonly review = computed(() => this.report()?.reviews.find(r => r.current));
  readonly validation = computed(() => this.report()?.attempts.find(a => a.current));
  readonly skipped = computed(() => this.validation()?.gates.filter(g => g.status === 'skipped').length ?? 0);
  readonly previousAttempts = computed(() => this.report()?.attempts.filter(a => !a.current) ?? []);
  readonly previousReviews = computed(() => this.report()?.reviews.filter(r => !r.current) ?? []);

  private readonly rates = signal(new Map<string, Rate>());
  readonly totals = computed(() => {
    const rows = this.report()?.usage ?? [];
    let cost = 0, tokens = 0, missing = 0, priced = rows.length > 0;
    for (const row of rows) {
      tokens += row.input + row.output;
      missing += row.unknown;
      const rate = this.rates().get(row.model);
      if (!rate || Object.values(rate).some(n => n === null || !Number.isFinite(n) || n < 0)) {
        priced = false;
      } else {
        cost += ((row.input - row.cached) * rate.input! + row.cached * rate.cached! + row.output * rate.output!) / 1e6;
      }
    }
    return { tokens, missing, cost: priced && !missing ? this.usd(cost) : undefined };
  });

  constructor() {
    this.route.queryParamMap.pipe(takeUntilDestroyed()).subscribe(query => {
      const repository = query.get('repository') ?? '';
      const state = query.get('state') ?? '';
      const status = query.get('status') ?? '';
      const changed = this.repository() !== repository;
      this.repository.set(repository);
      this.premergeOnly.set(query.get('stage') === 'premerge');
      this.state.set(Object.hasOwn(stateLabels, state) ? state : '');
      this.status.set(TASK_STATUSES.some(s => s === status) ? status : '');
      if (changed && this.current && !this.id()) this.refresh();
    });
    this.route.paramMap.pipe(takeUntilDestroyed()).subscribe(params => {
      this.id.set(params.get('taskId') ?? '');
      this.rates.set(new Map());
      this.post?.unsubscribe();
      this.sending.set(false);
      this.feedback.set('');
      this.refresh();
    });
  }

  filter(key: 'status' | 'state' | 'repository' | 'stage', value: string) {
    const queryParams = { ...this.query(), [key]: value || undefined };
    if (key === 'stage' && value) queryParams.status = undefined;
    if (key === 'status' && value && value !== 'review') queryParams.stage = undefined;
    void this.router.navigate([], {
      relativeTo: this.route, replaceUrl: true,
      queryParams,
    });
  }

  refresh() {
    if (!this.canRead() || this.sending()) return;
    this.current?.unsubscribe();
    this.loading.set(true);
    this.error.set('');
    this.list.set(null);
    this.report.set(null);
    this.confirmed.set([]);
    this.previewExpired.set(false);
    this.choose(null);
    const id = this.id();
    const error = (e: Error) => { this.loading.set(false); this.error.set(e.message); };
    if (id) {
      this.current = this.api.get<Report>('/quality/' + encodeURIComponent(id))
        .pipe(takeUntilDestroyed(this.destroy)).subscribe({
          next: value => {
            if (value.id !== id) return error(new Error('Получен отчёт по другой задаче.'));
            this.report.set(value);
            this.loading.set(false);
          }, error,
        });
    } else {
      const query = this.repository() ? '?repository=' + encodeURIComponent(this.repository()) : '';
      this.current = this.api.get<{ tasks: Summary[]; limited: boolean }>('/quality' + query)
        .pipe(takeUntilDestroyed(this.destroy)).subscribe({
          next: value => { this.list.set(value); this.loading.set(false); }, error,
        });
    }
  }

  mark(id: string, checked: boolean) {
    if (!this.eligible() || !this.canDecide() || this.sending() || this.error()) return;
    this.confirmed.update(ids => this.manual().filter(c => c.id === id ? checked : ids.includes(c.id)).map(c => c.id));
  }

  allowed(decision: Decision): boolean {
    if (decision === 'approve') return this.eligible() && !this.missing();
    return decision === 'accept' ? this.canAccept() : this.canRework();
  }

  choose(decision: Decision | null) {
    if (decision && (!this.canDecide() || !this.allowed(decision) || this.sending() || this.error())) return;
    this.reason = '';
    this.decision.set(decision);
    if (decision) requestAnimationFrame(() => document.getElementById('quality-reason')?.focus());
  }

  dismiss() {
    const action = this.decision();
    if (!action || this.sending()) return;
    this.choose(null);
    requestAnimationFrame(() => document.getElementById(this.error() ? 'quality-refresh' : 'quality-' + action)?.focus());
  }

  confirm() {
    const task = this.report();
    const decision = this.decision();
    const reason = this.reason.trim();
    if (!this.canDecide() || !task || !decision || this.sending() || this.error() || !reason || reason.length > 4000) return;
    const preview = this.premerge()?.preview;
    if (decision === 'approve' && preview && Date.parse(preview.expiresAt) <= Date.now()) this.previewExpired.set(true);
    if (!this.allowed(decision)) return;
    this.sending.set(true);
    this.feedback.set('');
    const version = this.version();
    const body = version
      ? { ...version, reason, confirmedCriteria: this.confirmed() }
      : { reason, expectedRevisionNumber: task.revision, expectedUpdatedAt: task.updatedAt };
    this.post = this.api.post('/quality/' + encodeURIComponent(task.id) + '/' + decision, body)
      .pipe(takeUntilDestroyed(this.destroy)).subscribe({
        next: () => {
          this.sending.set(false);
          this.feedback.set(decision === 'approve' ? 'Изменения одобрены. Исполнитель снимет пометку Draft при синхронизации. Слияние выполняется в GitLab.'
            : decision === 'accept' ? 'Результат принят. Задача завершена.' : 'Задача поставлена в очередь на доработку.');
          this.refresh();
        },
        error: err => {
          this.sending.set(false);
          this.error.set(err.message + ' Обновите отчёт и проверьте его перед повторной отправкой.');
        },
      });
  }

  rate(model: string): Rate {
    return this.rates().get(model) ?? { input: null, cached: null, output: null };
  }

  changeRate(model: string, field: keyof Rate, value: number | null) {
    this.rates.set(new Map(this.rates()).set(model, { ...this.rate(model), [field]: value }));
  }

  duration(ms?: number): string {
    if (ms == null) return 'Нет данных';
    if (ms < 1000) return this.number(ms) + ' мс';
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return seconds + ' с';
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + ' мин ' + seconds % 60 + ' с';
    return Math.floor(minutes / 60) + ' ч ' + minutes % 60 + ' мин';
  }
}
