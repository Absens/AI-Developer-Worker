import { DatePipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, DestroyRef, ElementRef, Injector, OnInit, afterNextRender, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { ButtonModule } from 'primeng/button';
import { InputTextModule } from 'primeng/inputtext';
import { MessageModule } from 'primeng/message';
import { TagModule } from 'primeng/tag';
import { Observable, Subscription } from 'rxjs';

import { ProjectDiagnosticsComponent } from '../components/project-diagnostics.component';
import { AgentOptionsDto, ManagedProjectDto, ProjectDefinitionDto, RepositoryOptionDto, SettingsViewDto } from '../models/settings.dto';
import { SettingsApiService } from '../services/settings-api.service';
import { SessionService } from '../services/session.service';
import { canUseCapability } from '../utils/task-ui';

type ProjectForm = Omit<ProjectDefinitionDto, 'minCoveragePercent' | 'maxReviewFixAttempts'> & {
  minCoveragePercent?: number | null;
  maxReviewFixAttempts?: number | null;
};

@Component({
  selector: 'app-settings-page',
  imports: [DatePipe, FormsModule, RouterLink, ButtonModule, InputTextModule, MessageModule, TagModule, ProjectDiagnosticsComponent],
  templateUrl: './settings-page.component.html',
  styleUrl: './settings-page.component.scss',
})
export class SettingsPageComponent implements OnInit {
  private readonly session = inject(SessionService);
  protected readonly canCreateTask = computed(() => canUseCapability(this.session.session(), 'canCreateTask'));
  protected readonly canManageSettings = computed(() => canUseCapability(this.session.session(), 'canManageSettings'));
  protected readonly diagnosticsFor = signal<string | null>(null);
  private readonly api = inject(SettingsApiService);
  private readonly destroy = inject(DestroyRef);
  private readonly host: ElementRef<HTMLElement> = inject(ElementRef);
  private readonly injector = inject(Injector);

  agents?: AgentOptionsDto;
  botToken = '';
  private agentRevision = 0;

  editAgents(): void {
    const view = this.view();
    if (!view?.agents) return;
    const { status, botCredentialConfigured, ...options } = view.agents;
    this.agents = options;
    this.agentRevision = view.revision;
    this.focusAfterRender('#settings-global-heading');
  }

  cancelAgents(restoreFocus = false): void {
    this.botToken = '';
    this.agents = undefined;
    if (restoreFocus) this.focusAfterRender('#settings-edit-agents');
  }

  saveAgents(): void {
    if (!this.agents || this.busy()) return;
    const request = this.api.saveAgents(this.agents, this.botToken.trim(), this.agentRevision);
    this.botToken = '';
    this.mutate(request, 'Общие настройки сохранены. Исполнитель применит их автоматически.', () => this.cancelAgents(true));
  }

  readonly view = signal<SettingsViewDto | undefined>(undefined);
  readonly projectSearch = signal('');
  readonly visibleProjects = computed(() => {
    const projects = this.view()?.projects ?? [];
    const query = this.projectSearch().trim().toLowerCase();
    if (!query) return projects;
    return projects.filter(({ desired, active }) =>
      [desired.name, desired.gitlabProjectId, desired.baseBranch, active?.definition.baseBranch]
        .some(value => value?.toLowerCase().includes(query)));
  });
  readonly error = signal('');
  readonly notice = signal('');
  readonly busy = signal(false);
  readonly refreshing = signal(false);
  readonly repositories = signal<RepositoryOptionDto[]>([]);
  readonly repositoriesLoading = signal(false);
  readonly repositoryError = signal(false);
  readonly nextPage = signal<number | null>(null);
  readonly editing = signal(false);
  readonly rotating = signal<string | undefined>(undefined);

  protected filterProjects(query: string): void {
    this.projectSearch.set(query);
    this.closeHiddenDiagnostics();
  }

  private closeHiddenDiagnostics(): void {
    if (!this.visibleProjects().some(item => item.id === this.diagnosticsFor())) this.diagnosticsFor.set(null);
  }

  connection = { name: '', origin: '', token: '' };
  rotationToken = '';
  project: ProjectForm = this.emptyProject();
  projectId: string | undefined;

  private editRevision = 0;
  private rotationRevision = 0;
  private repositoryRequest?: Subscription;
  private projectTrigger?: HTMLButtonElement;

  ngOnInit(): void {
    this.refresh();
    const timer = setInterval(() => {
      if (!this.editing() && !this.rotating() && !this.busy()) this.refresh(false);
    }, 5000);
    this.destroy.onDestroy(() => {
      this.cancelAgents();
      clearInterval(timer);
      this.connection.token = '';
      this.rotationToken = '';
    });
  }

  refresh(clear = true): void {
    if (this.refreshing()) return;
    this.refreshing.set(true);
    if (clear) this.error.set('');
    this.api.read().pipe(takeUntilDestroyed(this.destroy)).subscribe({
      next: (view) => {
        this.refreshing.set(false);
        if (view.revision >= (this.view()?.revision ?? 0)) this.applyView(view);
      },
      error: (error: unknown) => {
        this.refreshing.set(false);
        this.showError(error);
      },
    });
  }

  connect(): void {
    const view = this.view();
    if (!view || this.busy()) return;
    const firstConnection = !view.connections.length;
    const request = this.api.connect(this.connection, view.revision);
    this.connection = { ...this.connection, token: '' };
    this.mutate(request, 'Подключение проверено и сохранено.', () => {
      this.connection = { ...this.connection, name: '' };
      if (firstConnection) this.focusAfterRender('#settings-add-project');
    });
  }

  beginRotation(id: string): void {
    this.rotationRevision = this.view()?.revision ?? 0;
    this.rotating.set(id);
    this.rotationToken = '';
    this.focusAfterRender('#settings-rotation-token');
  }

  cancelRotation(trigger?: HTMLButtonElement): void {
    this.rotating.set(undefined);
    this.rotationToken = '';
    if (trigger) this.focusAfterRender(trigger);
  }

  rotate(): void {
    const id = this.rotating();
    if (!id || this.busy()) return;
    const request = this.api.rotate(id, this.rotationToken, this.rotationRevision);
    this.rotationToken = '';
    this.mutate(request, 'Токен проверен и заменён. Текущие запуски сохраняют своё окружение.', () => this.cancelRotation());
  }

  startProject(project?: ManagedProjectDto, trigger?: HTMLButtonElement): void {
    this.diagnosticsFor.set(null);
    this.projectId = project?.id;
    this.project = project ? structuredClone(project.desired) : this.emptyProject();
    this.projectTrigger = trigger;
    this.editRevision = this.view()?.revision ?? 0;
    this.resetRepositories();
    this.editing.set(true);
    this.error.set('');
    this.notice.set('');
    this.focusAfterRender('#settings-editor-heading');
  }

  closeProject(): void {
    this.editing.set(false);
    this.resetRepositories();
    if (this.projectTrigger) this.focusAfterRender(this.projectTrigger, '#settings-add-project');
    this.projectTrigger = undefined;
  }

  loadRepositories(page = 1): void {
    if (page === 1) {
      this.resetRepositories();
      this.project.gitlabProjectId = '';
    }
    const connectionId = this.project.connectionId;
    if (!connectionId) return;
    this.repositoryError.set(false);
    this.repositoriesLoading.set(true);
    this.repositoryRequest = this.api.repositories(connectionId, page)
      .pipe(takeUntilDestroyed(this.destroy))
      .subscribe({
        next: (result) => {
          this.repositories.update((previous) => [...previous, ...result.repositories]);
          this.nextPage.set(result.nextPage);
          this.repositoriesLoading.set(false);
        },
        error: (error: unknown) => {
          this.repositoriesLoading.set(false);
          if (this.accessDenied(error)) this.showError(error, true);
          else this.repositoryError.set(true);
        },
      });
  }

  selectRepository(): void {
    const repository = this.repositories().find((item) => item.id === this.project.gitlabProjectId);
    if (!repository) return;
    this.project.name = repository.name;
    this.project.baseBranch = repository.defaultBranch;
  }

  saveProject(): void {
    if (this.busy()) return;
    this.mutate(
      this.api.save(this.projectId, this.projectDefinition(), this.editRevision),
      'Настройки сохранены. У включённого проекта новая версия применяется между запусками.',
      () => {
        if (!this.projectId || !this.visibleProjects().some(item => item.id === this.projectId)) {
          this.projectSearch.set('');
        }
        this.closeProject();
      },
    );
  }

  setEnabled(project: ManagedProjectDto, enabled: boolean): void {
    const view = this.view();
    if (!view || this.busy()) return;
    this.mutate(this.api.enable(project.id, enabled, view.revision), enabled
      ? 'Запрошены проверка и применение. Следите за статусом проекта.'
      : 'Проект поставлен на паузу. Уже начатая работа продолжится.');
  }

  statusLabel(status: ManagedProjectDto['status']): string {
    return { draft: 'Не включён', pending: 'Ожидает применения', ready: 'Применено', error: 'Ошибка проверки', paused: 'На паузе' }[status];
  }

  statusSeverity(status: ManagedProjectDto['status']): 'secondary' | 'info' | 'success' | 'danger' {
    return ({ draft: 'secondary', pending: 'info', ready: 'success', error: 'danger', paused: 'secondary' } as const)[status];
  }

  workerLabel(state: string): string {
    const labels: Record<string, string> = { ready: 'Готов', running: 'Выполняет', error: 'Ошибка', paused: 'На паузе' };
    return labels[state] ?? state;
  }

  private emptyProject(): ProjectDefinitionDto {
    return {
      name: '', connectionId: '', gitlabProjectId: '', baseBranch: 'main',
      testCommand: 'npm test', lintCommand: 'npm run lint', timeoutSeconds: 1800, maxFixAttempts: 2,
    };
  }

  private projectDefinition(): ProjectDefinitionDto {
    const { minCoveragePercent, maxReviewFixAttempts, ...fields } = this.project;
    const definition: ProjectDefinitionDto = { ...fields };
    const optionalText = [
      'buildCommand', 'typeCheckCommand', 'securityScanCommand', 'sastCommand',
      'coverageCommand', 'coverageReportFile', 'visualRegressionCommand', 'visualQaDir', 'visualQaPath', 'model', 'economyModel',
      'previewDir', 'previewPath',
    ] as const;
    for (const key of optionalText) {
      const value = definition[key]?.trim();
      if (value) definition[key] = value;
      else delete definition[key];
    }
    if (definition.tokenBudget == null) delete definition.tokenBudget;
    if (!definition.premergeAcceptanceEnabled) delete definition.previewDir;
    if (!definition.previewDir) delete definition.previewPath;
    if (!definition.visualQaDir) {
      delete definition.visualQaPath;
      delete definition.qaScenariosEnabled;
    }
    if (definition.coverageCommand) {
      if (minCoveragePercent != null) definition.minCoveragePercent = minCoveragePercent;
    } else {
      delete definition.coverageReportFile;
    }
    if (maxReviewFixAttempts != null) definition.maxReviewFixAttempts = maxReviewFixAttempts;
    return definition;
  }

  private applyView(view: SettingsViewDto): void {
    this.view.set(view);
    if (view.projects.length < 2) this.projectSearch.set('');
    this.closeHiddenDiagnostics();
    const session = this.session.session();
    if (session && view.agents && view.agents.status !== 'pending' &&
        canUseCapability(session, 'canRunProjectManager') !== view.agents.projectManagerEnabled) {
      this.session.load();
    }
    if (!view.allowedOrigins.includes(this.connection.origin)) {
      this.connection.origin = view.allowedOrigins[0] ?? '';
    }
  }

  private resetRepositories(): void {
    this.repositoryRequest?.unsubscribe();
    this.repositories.set([]);
    this.nextPage.set(null);
    this.repositoriesLoading.set(false);
    this.repositoryError.set(false);
  }

  private mutate(request: Observable<SettingsViewDto>, message: string, completed?: () => void): void {
    this.busy.set(true);
    this.error.set('');
    this.notice.set('');
    request.pipe(takeUntilDestroyed(this.destroy)).subscribe({
      next: (view) => {
        if (view.revision >= (this.view()?.revision ?? 0)) this.applyView(view);
        this.busy.set(false);
        this.notice.set(message);
        completed?.();
      },
      error: (error: unknown) => {
        this.busy.set(false);
        this.showError(error, true);
      },
    });
  }

  private accessDenied(error: unknown): boolean {
    return error instanceof HttpErrorResponse && [401, 403].includes(error.status);
  }

  protected showError(error: unknown, focus = false): void {
    if (this.accessDenied(error)) {
      this.cancelAgents();
      this.diagnosticsFor.set(null);
      this.view.set(undefined);
      this.projectSearch.set('');
      this.editing.set(false);
      this.resetRepositories();
      this.cancelRotation();
      this.connection.token = '';
    }
    this.error.set(error instanceof HttpErrorResponse
      ? error.error?.error ?? 'Нет связи с сервером настроек.'
      : 'Не удалось выполнить действие.');
    if (focus) this.focusAfterRender('[data-testid="settings-error"]');
  }

  private focusAfterRender(target: string | HTMLElement, fallback?: string): void {
    afterNextRender(() => {
      const element = typeof target === 'string'
        ? this.host.nativeElement.querySelector<HTMLElement>(target)
        : target;
      if (element?.isConnected) element.focus();
      else if (fallback) this.host.nativeElement.querySelector<HTMLElement>(fallback)?.focus();
    }, { injector: this.injector });
  }
}
