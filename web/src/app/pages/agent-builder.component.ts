import { HttpErrorResponse } from '@angular/common/http';
import { Component, computed, DestroyRef, HostListener, inject, OnInit, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { interval } from 'rxjs';
import { ManagedProjectDto, SettingsViewDto } from '../models/settings.dto';
import { SessionService } from '../services/session.service';
import { SettingsApiService } from '../services/settings-api.service';
import { ProfileDraft, profileIssue, readOnly, Role, roles, templates, toDraft, toProfile } from '../utils/agent-profile';
import { canUseCapability } from '../utils/task-ui';

@Component({
  selector: 'app-agent-builder',
  imports: [FormsModule, RouterLink],
  templateUrl: './agent-builder.component.html',
  styleUrl: './agent-builder.component.scss',
})
export class AgentBuilderComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly destroy = inject(DestroyRef);
  private readonly settings = inject(SettingsApiService);
  private readonly session = inject(SessionService);
  readonly allowed = computed(() => canUseCapability(this.session.session(), 'canManageSettings'));
  readonly projects = signal<ManagedProjectDto[]>([]);
  readonly selected = signal<ManagedProjectDto | undefined>(undefined);
  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly conflict = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly drafts = signal<ProfileDraft[]>([]);
  readonly team = signal(false);
  readonly index = signal(0);
  readonly current = computed(() => this.drafts()[this.index()]);
  readonly issues = computed(() => this.drafts().map(draft => profileIssue(draft, this.drafts())));
  readonly executors = computed(() => this.drafts().filter(d => !readOnly(d.role)));
  readonly active = computed(() => this.executors().filter(d => d.enabled));
  readonly validation = computed(() => {
    if (this.drafts().length > 12) return 'В проекте можно создать до 12 профилей.';
    const invalid = this.issues().findIndex(Boolean);
    if (invalid >= 0) return (this.drafts()[invalid].name || 'Профиль ' + (invalid + 1)) + ' · ' + this.issues()[invalid];
    if (this.executors().length && !this.active().length) return 'Включите хотя бы одного исполнителя или удалите все профили исполнителей для возврата к стандартному набору.';
    return '';
  });
  readonly dirty = computed(() => {
    const saved = this.selected()?.desired;
    return !!saved && (this.team() !== !!saved.teamModeEnabled ||
      JSON.stringify(this.drafts()) !== JSON.stringify((saved.agentProfiles ?? []).map(toDraft)));
  });
  readonly templates = templates;
  readonly roles = roles;
  readonly readOnly = readOnly;
  readonly status = { draft: 'Черновик', paused: 'На паузе', pending: 'Ожидает применения', ready: 'Применено', error: 'Ошибка применения' };
  template: Role = 'frontend';
  deleting = false;
  private revision = 0;

  ngOnInit() {
    this.reload();
    interval(10000).pipe(takeUntilDestroyed(this.destroy)).subscribe(() => {
      if (!document.hidden && this.selected()?.status === 'pending' && !this.dirty() && !this.conflict()) this.reload(true);
    });
  }

  @HostListener('window:beforeunload', ['$event'])
  beforeUnload(event: BeforeUnloadEvent) {
    if (this.dirty() || this.saving()) event.preventDefault();
  }

  canLeave(): boolean {
    return !this.saving() && (!this.dirty() || window.confirm('Отменить несохранённые изменения команды?'));
  }

  reload(background = false) {
    if (!this.allowed() || this.loading() || this.saving() || !this.canLeave()) return;
    this.loading.set(true);
    const id = this.selected()?.id ?? this.route.snapshot.queryParamMap.get('project');
    this.settings.read().pipe(takeUntilDestroyed(this.destroy)).subscribe({
      next: view => {
        this.loading.set(false);
        // Background requests never overwrite edits started while awaiting a response.
        if (background && this.dirty()) return;
        const currentId = this.current()?.id;
        this.apply(view, id);
        if (background && currentId) this.choose(Math.max(0, this.drafts().findIndex(d => d.id === currentId)));
        if (!background) this.notice.set('');
      },
      error: error => this.fail(error),
    });
  }

  private apply(view: SettingsViewDto, id: string | null) {
    this.revision = view.revision;
    this.projects.set(view.projects);
    const project = id ? view.projects.find(p => p.id === id) : view.projects[0];
    this.edit(project);
    if (id && !project) this.error.set('Проект недоступен. Выберите другой проект.');
  }

  private edit(project?: ManagedProjectDto) {
    this.selected.set(project);
    this.drafts.set((project?.desired.agentProfiles ?? []).map(toDraft));
    this.team.set(!!project?.desired.teamModeEnabled);
    this.index.set(0);
    this.deleting = false;
    this.error.set('');
    this.conflict.set(false);
  }

  switchProject(select: HTMLSelectElement) {
    const project = this.projects().find(p => p.id === select.value);
    if (!project || !this.canLeave()) {
      select.value = this.selected()?.id ?? '';
      return;
    }
    this.notice.set('');
    this.edit(project);
    void this.router.navigate([], { relativeTo: this.route, queryParams: { project: project.id }, replaceUrl: true });
  }

  choose(index: number, focus = false) {
    this.index.set(index);
    this.deleting = false;
    if (focus) {
      const field = this.current() ? 'agent-name' : 'agent-template';
      requestAnimationFrame(() => document.getElementById(field)?.focus());
    }
  }

  update(patch: Partial<ProfileDraft>) {
    if (this.saving()) return;
    this.notice.set('');
    this.deleting = false;
    this.drafts.update(rows => rows.map((row, i) => this.index() === i ? { ...row, ...patch } : row));
  }

  add(copy?: ProfileDraft) {
    if (this.drafts().length >= 12 || this.saving()) return;
    const role = copy?.role ?? this.template;
    const { name, specialty, paths, instructions } = templates[role];
    const base = copy?.id && /^[a-z][a-z0-9-]{0,31}$/.test(copy.id) ? copy.id.slice(0, 29) : role;
    let id = base;
    for (let n = 2; this.drafts().some(d => d.id === id); n++) id = base + '-' + n;
    const profile: ProfileDraft = copy
      ? { ...copy, id, name: (copy.name.slice(0, 70) + ' · копия'), enabled: false }
      : { id, role, name, specialty, paths, instructions, budget: '',
        enabled: !readOnly(role) || !this.drafts().some(d => d.enabled && d.role === role) };
    this.drafts.update(rows => [...rows, profile]);
    this.choose(this.drafts().length - 1, true);
    this.notice.set('');
  }

  remove() {
    if (!this.deleting || this.saving()) return;
    this.drafts.update(rows => rows.filter((_, i) => this.index() !== i));
    this.choose(Math.max(0, Math.min(this.drafts().length - 1, this.index())), true);
    this.notice.set('');
  }

  single(role: 'planner' | 'reviewer') {
    return this.drafts().find(d => d.role === role && d.enabled)?.name || (role === 'planner' ? 'Штатный планировщик' : 'Штатный ревьюер');
  }

  save() {
    const project = this.selected();
    if (!project || !this.allowed() || this.saving() || this.loading() || !this.dirty() || this.validation() || this.conflict()) return;
    this.saving.set(true);
    this.error.set('');
    this.notice.set('');
    const index = this.index();
    this.settings.saveTeam(project.id, this.team(), this.drafts().map(toProfile), this.revision).pipe(takeUntilDestroyed(this.destroy)).subscribe({
      next: view => {
        this.saving.set(false);
        this.apply(view, project.id);
        if (!this.selected()) return;
        this.choose(Math.min(index, Math.max(0, this.drafts().length - 1)));
        this.notice.set('Команда сохранена. Изменения вступят в силу после применения новой версии проекта.');
      },
      error: error => this.fail(error),
    });
  }

  private fail(error: HttpErrorResponse) {
    this.saving.set(false);
    this.loading.set(false);
    if (error.status === 401 || error.status === 403) {
      this.projects.set([]);
      this.edit();
      this.error.set('Нет доступа к проектам.');
    } else if (error.status === 409) {
      this.conflict.set(true);
      this.error.set('Настройки изменились в другой сессии. Ваш черновик сохранён на этой странице. Скопируйте нужные правки и загрузите актуальную версию.');
    } else {
      this.error.set(error.error?.error || 'Нет ответа от сервера. Проверьте подключение и повторите запрос.');
    }
  }
}
