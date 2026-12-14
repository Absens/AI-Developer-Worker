import { Component, ElementRef, HostListener, computed, inject, input, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { Subject, catchError, map, of, switchMap, timer } from 'rxjs';
import { TaskApiService } from '../services/task-api.service';
import { statusLabel } from '../utils/task-ui';

export interface Destination {
  label: string;
  icon: string;
  route: string;
  group: string;
  keywords?: string;
}

interface Result {
  label: string;
  icon: string;
  hint: string;
  commands: string[];
  search?: string;
}

@Component({
  selector: 'app-quick-search',
  template: `
    <button class="trigger" type="button" aria-label="Поиск и переход" aria-haspopup="dialog"
      aria-keyshortcuts="Control+k Meta+k" data-testid="quick-search" (click)="open()">
      <i class="pi pi-search" aria-hidden="true"></i>
      <span>Поиск и переход</span><kbd>{{ shortcut }}</kbd>
    </button>
    <dialog #dialog aria-label="Поиск и переход" (close)="reset()" (click)="onBackdrop($event)">
      <div class="search-field">
        <i class="pi pi-search" aria-hidden="true"></i>
        <input #query type="text" autofocus autocomplete="off" maxlength="200" role="combobox"
          aria-label="Поиск задач и разделов" aria-controls="search-results" aria-expanded="true"
          [attr.aria-activedescendant]="results().length ? 'search-hit-' + index() : null"
          placeholder="Название задачи, ID или раздел" (input)="update(query.value)" (keydown)="onKey($event)" />
        <button type="button" aria-label="Закрыть поиск" (click)="dialog.close()"><i class="pi pi-times" aria-hidden="true"></i></button>
      </div>
      <div role="status" class="summary">
        {{ loading() ? 'Ищем задачи…' : failed() ? 'Задачи не загрузились. Повторите поиск в очереди.' :
          !term() ? 'Разделы консоли' : !matches() ? 'Совпадений нет' : 'Найдено в консоли' }}
      </div>
      <div role="listbox" aria-label="Результаты поиска" id="search-results">
        @for (option of results(); track $index) {
          <div role="option" [attr.id]="'search-hit-' + $index" [attr.aria-selected]="$index === index()"
            (click)="choose(option)">
            <i [class]="option.icon" aria-hidden="true"></i>
            <div>{{ option.label }}<small>{{ option.hint }}</small></div>
            @if ($index === index()) { <i class="pi pi-arrow-right" aria-hidden="true"></i> }
          </div>
        }
      </div>
      <footer>↑ ↓ Выбор <span>Enter Открыть</span><span>Esc Закрыть</span></footer>
    </dialog>
  `,
  styleUrl: './quick-search.component.scss',
})
export class QuickSearchComponent {
  private readonly router = inject(Router);
  private readonly api = inject(TaskApiService);
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');
  private readonly query = viewChild.required<ElementRef<HTMLInputElement>>('query');
  private readonly requests = new Subject<string>();
  private readonly tasks = signal<Result[]>([]);
  readonly destinations = input.required<Destination[]>();
  protected readonly shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K';
  protected readonly loading = signal(false);
  protected readonly failed = signal(false);
  protected readonly term = signal('');
  protected readonly index = signal(0);
  private movedSelection = false;
  private readonly sections = computed(() => this.destinations()
    .filter(item => [item.label, item.keywords].join(' ').toLowerCase().includes(this.term().toLowerCase()))
    .map(item => ({ label: item.label, icon: item.icon, hint: item.group, commands: [item.route] })));
  protected readonly matches = computed(() => this.sections().length + this.tasks().length);
  protected readonly results = computed<Result[]>(() => [
    ...this.sections(), ...this.tasks(),
    ...(this.term() && this.canSearchTasks() ? [{
      label: 'Искать в очереди', hint: this.term(), commands: ['/'], icon: 'pi pi-search', search: this.term(),
    }] : []),
  ]);

  constructor() {
    this.requests.pipe(
      // Invalidate a pending request immediately, including when closing or clearing the dialog.
      switchMap(search => search && this.canSearchTasks()
        ? timer(220).pipe(
            switchMap(() => this.api.listTasks({ search, limit: 6 })),
            map(response => response.tasks.map(t => ({
              label: t.title, icon: 'pi pi-file', commands: ['/', t.id],
              hint: [t.id, t.repositoryName, statusLabel(t.status)].filter(Boolean).join(' · '),
            }))),
            catchError(() => { this.failed.set(true); return of([]); }),
          )
        : of([])),
      takeUntilDestroyed(),
    ).subscribe(rows => {
      // Task hits are inserted just above the queue shortcut. Keep an explicit keyboard selection on it.
      const keepQueue = this.movedSelection && this.results()[this.index()]?.search;
      this.tasks.set(rows);
      this.loading.set(false);
      if (keepQueue) {
        this.index.set(this.results().length - 1);
        requestAnimationFrame(() => this.revealSelection());
      }
    });
  }

  private canSearchTasks(): boolean {
    return this.destinations().some(item => item.route === '/');
  }

  @HostListener('document:keydown', ['$event'])
  protected shortcutKey(event: KeyboardEvent): void {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.code !== 'KeyK') return;
    if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
    event.preventDefault();
    this.open();
  }

  protected open(): void {
    this.dialog().nativeElement.showModal();
    this.query().nativeElement.focus();
  }

  protected update(value: string): void {
    this.movedSelection = false;
    this.term.set(value.trim());
    this.index.set(0);
    this.tasks.set([]);
    this.failed.set(false);
    this.loading.set(!!this.term() && this.canSearchTasks());
    this.requests.next(this.term());
    this.dialog().nativeElement.querySelector('[role=listbox]')?.scrollTo(0, 0);
  }

  protected reset(): void {
    if (this.dialog().nativeElement.open) return;
    this.query().nativeElement.value = '';
    this.update('');
  }

  protected onBackdrop(event: MouseEvent): void {
    if (event.target === this.dialog().nativeElement) this.dialog().nativeElement.close();
  }

  protected onKey(event: KeyboardEvent): void {
    const count = this.results().length;
    if (!count || event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      this.choose(this.results()[this.index()]);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      this.movedSelection = true;
      this.index.update(i => (i + (event.key === 'ArrowDown' ? 1 : -1) + count) % count);
      this.revealSelection();
    }
  }

  private revealSelection(): void {
    document.getElementById('search-hit-' + this.index())?.scrollIntoView({ block: 'nearest' });
  }

  protected choose(option: Result): void {
    this.dialog().nativeElement.close();
    void this.router.navigate(option.commands, { queryParams: option.search ? { search: option.search } : undefined });
  }
}
