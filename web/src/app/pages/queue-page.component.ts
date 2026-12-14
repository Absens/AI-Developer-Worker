import { DOCUMENT, Location } from '@angular/common';
import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { EMPTY, Subject, catchError, debounceTime, map, switchMap } from 'rxjs';
import { ButtonModule } from 'primeng/button';
import { InputTextModule } from 'primeng/inputtext';
import { MessageModule } from 'primeng/message';
import { MultiSelectModule } from 'primeng/multiselect';
import { SelectModule } from 'primeng/select';
import { SkeletonModule } from 'primeng/skeleton';
import { TagModule } from 'primeng/tag';

import { TaskDetailPanelComponent } from '../components/task-detail-panel.component';
import { TaskStatusDto, TaskSummaryDto } from '../models/human-api.dto';
import { SessionService } from '../services/session.service';
import { TaskApiService, TaskListFilters } from '../services/task-api.service';
import { RepositoryDirectoryService } from '../services/repository-directory.service';
import {
  QUEUE_GROUP_STATUSES,
  TASK_STATUSES,
  canUseCapability,
  formatDate,
  projectGoalPriorityLabel,
  statusLabel,
  statusSeverity,
  truncate,
} from '../utils/task-ui';

interface QueueGroup {
  status: TaskStatusDto | 'other';
  tasks: TaskSummaryDto[];
}

const ATTENTION_STATUSES: TaskStatusDto[] = ['awaiting_human', 'failed', 'blocked', 'human_testing', 'review'];
const SHORTCUTS: { id: string; label: string; icon: string; statuses: TaskStatusDto[] }[] = [
  { id: 'all', label: 'Все', icon: 'pi-list', statuses: [] },
  { id: 'attention', label: 'Нужна реакция', icon: 'pi-bell', statuses: ['awaiting_human', 'failed', 'blocked'] },
  { id: 'running', label: 'В работе', icon: 'pi-play-circle',
    statuses: ['claimed', 'analyzing', 'decomposing', 'implementing', 'validating', 'fixing_review'] },
  { id: 'acceptance', label: 'На приёмке', icon: 'pi-check-square', statuses: ['human_testing'] },
  { id: 'done', label: 'Завершены', icon: 'pi-check-circle', statuses: ['done'] },
];

const GROUP_ORDER = [
  ...ATTENTION_STATUSES,
  ...QUEUE_GROUP_STATUSES.filter((status) => !ATTENTION_STATUSES.includes(status)),
];

const EMPTY_FILTERS = {
  search: '',
  status: [] as TaskStatusDto[],
  repository: '',
  queue: '',
  priority: '',
  worker: '',
  tag: '',
};

@Component({
  selector: 'app-queue-page',
  imports: [
    ButtonModule,
    InputTextModule,
    MessageModule,
    MultiSelectModule,
    SelectModule,
    ReactiveFormsModule,
    RouterLink,
    SkeletonModule,
    TagModule,
    TaskDetailPanelComponent,
  ],
  templateUrl: './queue-page.component.html',
  styleUrl: './queue-page.component.scss',
})
export class QueuePageComponent implements OnInit {
  private readonly taskApi = inject(TaskApiService);
  private readonly session = inject(SessionService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);
  private readonly document = inject(DOCUMENT);
  private readonly location = inject(Location);
  protected readonly repositories = inject(RepositoryDirectoryService);
  private readonly requests = new Subject<TaskListFilters>();
  private lastFilterKey: string | undefined;

  protected readonly limit = 100;
  protected readonly statusOptions = GROUP_ORDER.map((status) => ({
    label: statusLabel(status),
    value: status,
  }));
  protected readonly statusLabel = statusLabel;
  protected readonly statusSeverity = statusSeverity;
  protected readonly priorityLabel = projectGoalPriorityLabel;
  protected readonly formatDate = formatDate;
  protected readonly truncate = truncate;

  protected readonly filters = new FormGroup({
    search: new FormControl('', { nonNullable: true }),
    status: new FormControl<TaskStatusDto[]>([], { nonNullable: true }),
    repository: new FormControl('', { nonNullable: true }),
    queue: new FormControl('', { nonNullable: true }),
    priority: new FormControl('', { nonNullable: true }),
    worker: new FormControl('', { nonNullable: true }),
    tag: new FormControl('', { nonNullable: true }),
  });

  protected readonly queueQuery = signal<Record<string, string | TaskStatusDto[]>>({});
  protected readonly showExtraFilters = signal(false);
  protected readonly shortcuts = SHORTCUTS;
  protected readonly activeShortcut = computed(() => {
    const current = this.queueQuery()['status'] ?? [];
    return SHORTCUTS.find(item => current.length === item.statuses.length &&
      item.statuses.every(status => current.includes(status)))?.id;
  });
  protected readonly collapsed = signal<Set<string>>(new Set());
  protected readonly actionHints: Partial<Record<QueueGroup['status'], string>> = {
    awaiting_human: 'Ответьте на вопрос агента',
    failed: 'Проверьте причину сбоя',
    blocked: 'Устраните причину остановки',
    human_testing: 'Проверьте результат',
    review: 'Изменения отправлены на проверку',
    ready: 'В очереди на выполнение',
    new: 'Черновики',
  };
  protected readonly extraFilterCount = computed(() =>
    ['queue', 'priority', 'worker', 'tag'].filter(key => this.queueQuery()[key]).length +
    (this.activeShortcut() ? 0 : 1),
  );
  protected readonly hasFilters = computed(() => Object.keys(this.queueQuery()).length > 0);
  protected readonly tasks = signal<TaskSummaryDto[]>([]);
  protected readonly selectedId = signal<string | null>(null);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | undefined>(undefined);
  protected readonly nextCursor = signal<string | undefined>(undefined);
  protected readonly repositoryOptions = computed(() => {
    const options = new Map(this.repositories.options().map(({ id, label }) => [id, label]));
    for (const task of this.tasks()) {
      if (task.repositoryName && !options.has(task.repositoryName)) {
        options.set(task.repositoryName, task.repositoryName);
      }
    }
    const selected = this.queueQuery()['repository'];
    if (typeof selected === 'string' && !options.has(selected)) options.set(selected, selected);
    return [
      { id: '', label: 'Все репозитории' },
      ...Array.from(options, ([id, label]) => ({ id, label })),
    ];
  });
  protected readonly visibleGroups = computed<QueueGroup[]>(() => {
    const groups = new Map<QueueGroup['status'], TaskSummaryDto[]>();
    for (const task of this.tasks()) {
      const key = QUEUE_GROUP_STATUSES.includes(task.status) ? task.status : 'other';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(task);
    }
    return [...GROUP_ORDER, 'other' as const].flatMap(status => {
      const tasks = groups.get(status);
      return tasks ? [{ status, tasks }] : [];
    });
  });

  ngOnInit(): void {
    this.requests
      .pipe(
        switchMap((filters) => this.taskApi.listTasks(filters).pipe(
          map((response) => ({ response, append: !!filters.cursor })),
          catchError((error: unknown) => {
            this.error.set(error instanceof Error ? error.message : String(error));
            this.loading.set(false);
            return EMPTY;
          }),
        )),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ response, append }) => {
        if (append) {
          const merged = new Map(this.tasks().map((task) => [task.id, task]));
          response.tasks.forEach((task) => merged.set(task.id, task));
          this.tasks.set([...merged.values()]);
        } else {
          this.tasks.set(response.tasks);
        }
        this.nextCursor.set(response.nextCursor);
        this.loading.set(false);
      });

    this.route.queryParamMap.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((params) => {
      const textFilter = (key: 'search' | 'repository' | 'queue' | 'priority' | 'worker' | 'tag'): string => {
        const current = this.filters.controls[key].value;
        const fromUrl = params.get(key) ?? '';
        return current.trim() === fromUrl ? current : fromUrl;
      };
      this.filters.setValue({
        search: textFilter('search'),
        status: params.getAll('status')
          .filter((status): status is TaskStatusDto => TASK_STATUSES.includes(status as TaskStatusDto)),
        repository: textFilter('repository'),
        queue: textFilter('queue'),
        priority: textFilter('priority'),
        worker: textFilter('worker'),
        tag: textFilter('tag'),
      }, { emitEvent: false });
      this.queueQuery.set(this.currentQuery());
      const previousSelection = this.selectedId();
      const selection = params.get('selected');
      this.selectedId.set(selection);
      if (previousSelection && !selection) {
        this.focusAfterRender('queue-task-' + previousSelection, 'queue-search');
      }
      const key = JSON.stringify(this.currentFilters());
      if (key !== this.lastFilterKey) {
        this.collapsed.set(new Set());
        if (!this.lastFilterKey && this.extraFilterCount()) this.showExtraFilters.set(true);
        this.loadTasks();
      }
    });

    this.filters.valueChanges
      .pipe(debounceTime(250), takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.applyFilters());
  }

  protected async selectTask(taskId: string, event: MouseEvent): Promise<void> {
    const narrow = this.isNarrow();
    const addHistoryEntry = narrow && !this.selectedId();
    if (addHistoryEntry && JSON.stringify(this.currentQuery()) !== JSON.stringify(this.queueQuery())) {
      await this.navigateWithFilters(null);
    }
    const navigated = await this.navigateWithFilters(taskId, addHistoryEntry);
    if (!navigated) {
      return;
    }
    const panel = this.document.getElementById('queue-task-panel');
    panel?.scrollTo({ top: 0 });
    if (narrow) window.scrollTo(0, 0);
    if (event.detail === 0 || narrow) {
      this.focusAfterRender('queue-back');
    }
  }

  protected clearSelection(): void {
    const state = this.location.getState() as { queueOpenedFromList?: boolean } | null;
    if (state?.queueOpenedFromList) {
      this.location.back();
    } else {
      void this.navigateWithFilters(null);
    }
  }

  protected applyShortcut(statuses: TaskStatusDto[]): void {
    this.filters.controls.status.setValue([...statuses], { emitEvent: false });
    this.applyFilters();
  }

  protected toggleGroup(status: QueueGroup['status']): void {
    const next = new Set(this.collapsed());
    if (!next.delete(status)) next.add(status);
    this.collapsed.set(next);
  }

  protected applyFilters(): void {
    void this.navigateWithFilters(this.selectedId());
  }

  protected canCreateTask(): boolean {
    return canUseCapability(this.session.session(), 'canCreateTask');
  }

  protected resetFilters(): void {
    this.filters.setValue(EMPTY_FILTERS, { emitEvent: false });
    this.applyFilters();
    this.document.getElementById('queue-search')?.focus();
  }

  protected loadTasks(cursor?: string): void {
    const filters = this.currentFilters();
    this.lastFilterKey = JSON.stringify(filters);
    if (!cursor) this.nextCursor.set(undefined);
    this.loading.set(true);
    this.error.set(undefined);
    this.requests.next({ ...filters, cursor });
  }

  private currentFilters(): TaskListFilters {
    const value = this.filters.getRawValue();
    return {
      status: [...(value.status ?? [])].sort(),
      search: value.search.trim(),
      repository: value.repository.trim(),
      queue: value.queue.trim(),
      priority: value.priority.trim(),
      worker: value.worker.trim(),
      tag: value.tag.trim(),
      limit: this.limit,
    };
  }

  private currentQuery(): Record<string, string | TaskStatusDto[]> {
    const { status, repository, queue, priority, worker, tag } = this.currentFilters();
    const search = this.filters.controls.search.value.trim();
    return {
      ...(search ? { search } : {}),
      ...(status?.length ? { status } : {}),
      ...(repository ? { repository } : {}),
      ...(queue ? { queue } : {}),
      ...(priority ? { priority } : {}),
      ...(worker ? { worker } : {}),
      ...(tag ? { tag } : {}),
    };
  }

  private navigateWithFilters(selected: string | null, addHistoryEntry = false): Promise<boolean> {
    return this.router.navigate([], {
      relativeTo: this.route,
      queryParams: {
        ...this.currentQuery(),
        ...(selected ? { selected } : {}),
      },
      replaceUrl: !addHistoryEntry,
      ...(addHistoryEntry ? { state: { queueOpenedFromList: true } } : {}),
    });
  }

  private focusAfterRender(id: string, fallback?: string): void {
    this.document.defaultView?.requestAnimationFrame(() => {
      if (this.destroyRef.destroyed) {
        return;
      }
      const target = this.document.getElementById(id);
      const hiddenGroup = target?.closest('.task-row-list[hidden]');
      const visibleTarget = hiddenGroup
        ? this.document.getElementById('toggle-' + hiddenGroup.id)
        : target;
      (visibleTarget ?? (fallback ? this.document.getElementById(fallback) : null))?.focus();
    });
  }

  private isNarrow(): boolean {
    return this.document.defaultView?.matchMedia('(max-width: 1099px)').matches ?? false;
  }
}
