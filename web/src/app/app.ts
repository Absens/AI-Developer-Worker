import { FormsModule } from '@angular/forms';
import { InputTextModule } from 'primeng/inputtext';
import { AdminCredentialService } from './services/admin-credential.service';
import { Component, computed, inject, signal, viewChild, ElementRef, HostListener } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink, RouterOutlet } from '@angular/router';
import { ButtonModule } from 'primeng/button';
import { ConfirmDialogModule } from 'primeng/confirmdialog';
import { MessageModule } from 'primeng/message';
import { TagModule } from 'primeng/tag';
import { ToastModule } from 'primeng/toast';
import { filter } from 'rxjs';

import { SessionRoleDto } from './models/human-api.dto';
import { SessionService } from './services/session.service';
import { canUseCapability } from './utils/task-ui';

import { QuickSearchComponent, type Destination } from './components/quick-search.component';

interface NavItem extends Destination {
  testId: string;
  capability?: string;
}

const ROLE_LABELS: Record<SessionRoleDto, string> = {
  viewer: 'Наблюдатель',
  developer: 'Разработчик',
  operator: 'Оператор',
  admin: 'Администратор',
};

@Component({
  selector: 'app-root',
  imports: [
    FormsModule, InputTextModule,
    ButtonModule,
    ConfirmDialogModule,
    MessageModule,
    RouterLink,
    QuickSearchComponent,
    RouterOutlet,
    TagModule,
    ToastModule,
  ],
  templateUrl: './app.html',
  styleUrl: './app.scss'
})
export class App {
  protected adminToken = '';
  private readonly credential = inject(AdminCredentialService);
  private readonly router = inject(Router);

  protected readonly menuOpen = signal(false);
  protected readonly activeSection = signal<string | undefined>(undefined);
  protected readonly roleLabels = ROLE_LABELS;

  protected login(): void {
    this.credential.set(this.adminToken);
    this.adminToken = '';
    this.sessionService.load();
  }
  protected logout(): void {
    this.credential.clear();
    this.sessionService.clear();
    this.sessionService.load();
  }

  protected readonly sessionService = inject(SessionService);
  private readonly menuButton = viewChild<ElementRef<HTMLButtonElement>>('menuButton');
  private readonly navItems: NavItem[] = [
    { group: 'Работа', label: 'Очередь задач', icon: 'pi pi-list', route: '/', testId: 'nav-queue', capability: 'canReadTasks' },
    { group: 'Работа', label: 'AI-команда', icon: 'pi pi-objects-column', route: '/command-center',
      testId: 'nav-command-center', capability: 'canReadOperations', keywords: 'центр управления агенты аналитика расходы память' },
    { group: 'Работа', label: 'Новая задача', icon: 'pi pi-plus-circle', route: '/new',
      testId: 'nav-create', capability: 'canCreateTask', keywords: 'создать задачу' },
    { group: 'Работа', label: 'Приёмка', icon: 'pi pi-shield', route: '/quality',
      testId: 'nav-quality', capability: 'canReadTasks', keywords: 'AI Quality Center приемка качество результат проверки ревью' },
    { group: 'Планирование', label: 'Обсуждения', icon: 'pi pi-comments', route: '/workspace',
      testId: 'nav-workspace', capability: 'canUseWorkspace', keywords: 'AI Workspace чат диалоги Codex' },
    { group: 'Планирование', label: 'Цели проекта', icon: 'pi pi-sitemap', route: '/goals',
      testId: 'nav-goals', capability: 'canReadProjectGoals', keywords: 'стратегия' },
    { group: 'Планирование', label: 'Предложения', icon: 'pi pi-verified', route: '/proposals',
      testId: 'nav-proposals', capability: 'canReadTasks' },
    { group: 'Управление', label: 'Операции', icon: 'pi pi-server', route: '/operations',
      testId: 'nav-operations', capability: 'canReadOperations', keywords: 'ошибки воркеры мониторинг исполнители' },
    { group: 'Управление', label: 'Конструктор агентов', icon: 'pi pi-users', route: '/agents',
      testId: 'nav-agents', capability: 'canManageSettings', keywords: 'модели состав команды' },
    { group: 'Управление', label: 'Настройки', icon: 'pi pi-cog', route: '/settings',
      testId: 'nav-settings', capability: 'canManageSettings', keywords: 'проекты Telegram GitLab' },
  ];
  protected readonly visibleNavItems = computed(() => {
    const session = this.sessionService.session();
    return this.navItems.filter(item => !item.capability || canUseCapability(session, item.capability));
  });
  protected readonly groups = computed(() => {
    const items = this.visibleNavItems();
    return [...new Set(items.map(item => item.group))].map(group => ({
      name: group, items: items.filter(item => item.group === group),
    }));
  });

  @HostListener('document:keydown.escape')
  protected dismissMenu(): void {
    if (!this.menuOpen() || document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
    this.menuOpen.set(false);
    this.menuButton()?.nativeElement.focus();
  }

  constructor() {
    this.updateActiveSection();
    this.router.events.pipe(
      filter((event): event is NavigationEnd => event instanceof NavigationEnd),
      takeUntilDestroyed(),
    ).subscribe((event) => {
      const nextPath = event.urlAfterRedirects.split(/[?#]/u)[0];
      if (this.currentPath !== nextPath) {
        this.currentPath = nextPath;
        window.scrollTo(0, 0);
      }
      this.updateActiveSection();
    });
    this.sessionService.load();
  }

  private currentPath = '';

  protected closeMenu(event: MouseEvent, main: HTMLElement): void {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !this.menuOpen()) {
      return;
    }
    this.menuOpen.set(false);
    main.focus({ preventScroll: true });
  }

  private updateActiveSection(): void {
    const path = this.router.routerState.snapshot.root.firstChild?.routeConfig?.path;
    const section = path === ':taskId' ? '' : path?.split('/')[0];
    this.activeSection.set(section === undefined ? undefined : `/${section}`);
    this.menuOpen.set(false);
  }

  protected retrySession(): void {
    this.sessionService.load();
  }

  protected authModeLabel(): string {
    const authMode = this.sessionService.session()?.authMode;
    if (authMode === 'localhost') {
      return 'Локальная разработка';
    }
    if (authMode === 'bearer') {
      return 'Вход по токену';
    }
    return 'Доверенный прокси';
  }

}
