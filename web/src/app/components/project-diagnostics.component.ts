import { DatePipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import {
  Component, DestroyRef, ElementRef, Injector, OnChanges, OnInit, afterNextRender,
  computed, inject, input, output, signal, viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ButtonModule } from 'primeng/button';
import { TagModule } from 'primeng/tag';
import { Subscription } from 'rxjs';

import { DiagnosticMode, ManagedProjectDto, ProjectDiagnosticsDto } from '../models/settings.dto';
import { SettingsApiService } from '../services/settings-api.service';

const staleMessage = 'Настройки изменились. Проверьте готовность проекта заново.';

@Component({
  selector: 'app-project-diagnostics',
  imports: [DatePipe, ButtonModule, TagModule],
  templateUrl: './project-diagnostics.component.html',
  styleUrl: './project-diagnostics.component.scss',
})
export class ProjectDiagnosticsComponent implements OnInit, OnChanges {
  readonly project = input.required<ManagedProjectDto>();
  readonly registryRevision = input.required<number>();
  readonly disabled = input(false);
  readonly denied = output<HttpErrorResponse>();
  readonly conflict = output<void>();

  private readonly api = inject(SettingsApiService);
  private readonly destroy = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');
  private readonly prompt = viewChild<ElementRef<HTMLElement>>('prompt');
  private readonly validationButton = viewChild<ElementRef<HTMLButtonElement>>('validationButton');
  private request?: Subscription;
  private reviewed?: { id: string; projectRevision: number; registryRevision: number };

  protected readonly pending = signal<DiagnosticMode | null>(null);
  protected readonly report = signal<ProjectDiagnosticsDto | null>(null);
  protected readonly message = signal('');
  protected readonly confirming = signal(false);
  protected readonly expanded = signal(false);
  protected readonly overview = computed(() => {
    const report = this.report();
    const checks = report?.checks ?? [];
    const important = checks.filter(check => check.status === 'warn' || check.status === 'fail' ||
      (report?.mode === 'validate' && ['typecheck', 'lint', 'tests', 'build'].includes(check.id)));
    const compact = checks.length > 6 && important.length < checks.length;
    return {
      compact, rows: compact && !this.expanded() ? important : checks,
      passed: checks.filter(item => item.status === 'pass').length,
      skipped: checks.filter(item => item.status === 'skipped').length,
    };
  });
  protected readonly status = {
    pass: { label: 'Пройдено', icon: 'pi-check-circle', severity: 'success' },
    warn: { label: 'Внимание', icon: 'pi-exclamation-triangle', severity: 'warn' },
    fail: { label: 'Ошибка', icon: 'pi-times-circle', severity: 'danger' },
    skipped: { label: 'Пропущено', icon: 'pi-minus-circle', severity: 'secondary' },
  } as const;
  protected readonly applied = computed(() => {
    const project = this.project();
    return project.enabled && project.status === 'ready' && project.active?.revision === project.revision;
  });
  protected readonly canValidate = computed(() =>
    this.applied() && this.report()?.mode === 'inspect' && this.report()?.canValidate === true,
  );
  protected readonly commands = computed(() => {
    const definition = this.project().active?.definition;
    if (!definition) return [];
    return [
      { label: 'Проверка типов', value: definition.typeCheckCommand },
      { label: 'Линтер', value: definition.lintCommand },
      { label: 'Тесты', value: definition.testCommand },
      { label: 'Сборка', value: definition.buildCommand },
    ].filter(item => item.value?.trim());
  });

  // The settings page creates this panel only on explicit request. Polling must
  // never rerun diagnostics or transfer a confirmation to another revision.
  ngOnInit(): void {
    this.run('inspect');
  }

  ngOnChanges(): void {
    if (this.reviewed && !this.isCurrent()) {
      this.request?.unsubscribe();
      this.reviewed = undefined;
      this.pending.set(null);
      this.confirming.set(false);
      this.report.set(null);
      this.message.set(staleMessage);
    }
  }

  private isCurrent(): boolean {
    const project = this.project();
    return this.reviewed?.id === project.id && this.reviewed.projectRevision === project.revision &&
      this.reviewed.registryRevision === this.registryRevision();
  }

  protected confirm(open: boolean): void {
    if (open && (!this.canValidate() || this.disabled() || !this.isCurrent())) return;
    this.confirming.set(open);
    afterNextRender(() => (open ? this.prompt() : this.validationButton())?.nativeElement.focus(),
      { injector: this.injector });
  }

  protected run(mode: DiagnosticMode): void {
    if (this.pending() || this.disabled()) return;
    if (mode === 'validate' && (!this.confirming() || !this.canValidate() || !this.isCurrent())) return;
    const { id, revision } = this.project();
    const registryRevision = this.registryRevision();
    this.reviewed = { id, projectRevision: revision, registryRevision };
    this.expanded.set(false);
    this.confirming.set(false);
    this.pending.set(mode);
    this.message.set('');
    this.report.set(null);
    this.heading()?.nativeElement.focus();
    this.request = this.api.diagnostics(id, registryRevision, mode).pipe(takeUntilDestroyed(this.destroy)).subscribe({
      next: report => {
        this.pending.set(null);
        if (!this.isCurrent() || report.projectId !== id || report.projectRevision !== revision || report.mode !== mode) {
          this.message.set('Отчёт не соответствует проекту или версии. Повторите проверку.');
          this.conflict.emit();
          return;
        }
        this.report.set(report);
      },
      error: (error: HttpErrorResponse) => {
        this.pending.set(null);
        if (error.status === 401 || error.status === 403) {
          this.denied.emit(error);
          return;
        }
        this.message.set(error.error?.error || (error.status === 409
          ? 'Проект занят или настройки изменились. Повторите проверку позже.'
          : 'Не удалось получить отчёт. Проверьте соединение и повторите проверку.'));
        if (error.status === 409) this.conflict.emit();
      },
    });
  }
}
