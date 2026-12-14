import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideAnimationsAsync } from '@angular/platform-browser/animations/async';
import { provideRouter } from '@angular/router';
import Aura from '@primeuix/themes/aura';
import { providePrimeNG } from 'primeng/config';

import { ProjectDiagnosticsDto, SettingsViewDto } from '../models/settings.dto';
import { SessionService } from '../services/session.service';
import { viewerSession } from '../testing/human-api.fixtures';
import { SettingsPageComponent } from './settings-page.component';

const definition = {
  name: 'Портал', baseBranch: 'release', gitlabProjectId: '44', connectionId: 'git',
  testCommand: 'npm test', lintCommand: 'npm run lint', maxFixAttempts: 2, timeoutSeconds: 60,
};
const settings: SettingsViewDto = {
  revision: 15, workers: [], allowedOrigins: ['https://gitlab.test'],
  connections: [{ id: 'git', name: 'GitLab', origin: 'https://gitlab.test', revision: 1, credentialConfigured: true }],
  projects: [
    { id: 'site', revision: 4, desired: definition, status: 'ready', enabled: true,
      active: { revision: 4, definition, cloneUrl: 'https://gitlab.test/team/site.git' } },
    { id: 'shop', revision: 2, desired: { ...definition, name: 'Склад', gitlabProjectId: '51' },
      enabled: false, status: 'draft' },
  ],
};
const report: ProjectDiagnosticsDto = {
  projectId: 'site', projectRevision: 4, mode: 'inspect', status: 'pass', canValidate: true,
  checkedAt: '2026-12-14T05:30:08Z',
  checks: [{ id: 'checkout', label: 'Рабочая копия', status: 'pass', detail: 'Ветка совпадает.' }],
};
const endpoint = '/api/settings/projects/site/diagnostics';

describe('Managed project readiness', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [SettingsPageComponent],
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([]), provideAnimationsAsync('noop'),
        providePrimeNG({ theme: { preset: Aura } })],
    }).compileComponents();
  });
  afterEach(() => TestBed.inject(HttpTestingController).verify());

  function open(admin = true) {
    const http = TestBed.inject(HttpTestingController);
    TestBed.inject(SessionService).load();
    http.expectOne('/api/session').flush(admin
      ? { ...viewerSession, role: 'admin', capabilities: { canManageSettings: true } }
      : viewerSession);
    const fixture = TestBed.createComponent(SettingsPageComponent);
    const render = () => fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    const find = (testId: string) => host.querySelector<HTMLElement>('[data-testid="' + testId + '"]');
    const click = (testId: string, index = 0) => {
      host.querySelectorAll<HTMLButtonElement>('[data-testid="' + testId + '"]')[index].click();
      render();
    };
    const refresh = (data: SettingsViewDto) => {
      fixture.componentInstance.refresh();
      http.expectOne('/api/settings').flush(data);
      render();
    };
    render();
    http.expectOne('/api/settings').flush(settings);
    render();
    return { http, render, click, find, refresh };
  }

  it('pins validation to an inspected registry revision and requires explicit confirmation', () => {
    const { http, render, click, find, refresh } = open();
    click('project-diagnostics');
    const inspection = http.expectOne(endpoint);
    expect(inspection.request.method).toBe('POST');
    expect(inspection.request.body).toEqual({ expectedRevision: 15, mode: 'inspect' });
    inspection.flush(report);
    render();
    click('diagnostics-validate');
    expect(find('diagnostics-confirmation')?.textContent).toContain('npm run lint');
    refresh(structuredClone(settings));
    expect(find('diagnostics-confirm')).not.toBeNull();
    click('diagnostics-cancel');
    http.expectNone(endpoint);
    click('diagnostics-validate');
    click('diagnostics-confirm');
    expect(find('diagnostics-confirm')).toBeNull();
    const run = http.expectOne(endpoint);
    expect(run.request.body).toEqual({ expectedRevision: 15, mode: 'validate' });
    run.flush({ ...report, mode: 'validate', status: 'fail', checks: [
      { id: 'lint', label: 'Линтер', status: 'fail', detail: 'Ошибка', hint: 'Исправьте отступы.', durationMs: 65 },
    ] });
    render();
    expect(find('diagnostics-panel')?.textContent).toContain('Исправьте отступы.');
    expect(find('diagnostics-panel')?.textContent).toContain('65 мс');
  });

  it('invalidates an open confirmation or pending request when settings change', () => {
    const { http, render, click, find, refresh } = open();
    click('project-diagnostics');
    http.expectOne(endpoint).flush(report);
    render();
    click('diagnostics-validate');
    refresh({ ...settings, revision: 16 });
    expect(find('diagnostics-confirm')).toBeNull();
    expect(find('diagnostics-checks')).toBeNull();
    expect(find('diagnostics-error')?.textContent).toContain('изменились');
    click('diagnostics-repeat');
    const next = http.expectOne(endpoint);
    expect(next.request.body).toEqual({ expectedRevision: 16, mode: 'inspect' });
    refresh({ ...settings, revision: 17 });
    expect(next.cancelled).toBeTrue();
    expect(find('diagnostics-progress')).toBeNull();
  });

  it('clears a pending request when switching projects and never validates drafts', () => {
    const { http, render, click, find } = open();
    click('project-diagnostics');
    const first = http.expectOne(endpoint);
    click('project-diagnostics', 1);
    expect(first.cancelled).toBeTrue();
    http.expectOne('/api/settings/projects/shop/diagnostics').flush({ ...report, projectId: 'shop', projectRevision: 2 });
    render();
    expect(find('diagnostics-panel')?.textContent).toContain('Склад');
    expect(find('diagnostics-blocked')?.textContent).toContain('включите проект');
    expect(find('diagnostics-validate')).toBeNull();
  });

  it('honours server eligibility and refuses a report for another project', () => {
    const { http, render, click, find } = open();
    click('project-diagnostics');
    http.expectOne(endpoint).flush({ ...report, canValidate: false });
    render();
    expect(find('diagnostics-validate')).toBeNull();
    click('diagnostics-repeat');
    http.expectOne(endpoint).flush({ ...report, projectId: 'shop' });
    http.expectOne('/api/settings').flush(settings);
    render();
    expect(find('diagnostics-checks')).toBeNull();
    expect(find('diagnostics-error')?.textContent).toContain('не соответствует');
  });

  it('shows a lock error, refreshes the registry, and removes controls when access expires', () => {
    const { http, render, click, find } = open();
    click('project-diagnostics');
    http.expectOne(endpoint).flush({ error: 'Проект занят.' }, { status: 409, statusText: 'Conflict' });
    http.expectOne('/api/settings').flush(settings);
    render();
    expect(find('diagnostics-error')?.textContent).toContain('Проект занят.');
    click('diagnostics-repeat');
    http.expectOne(endpoint).flush({ error: 'Доступ закрыт.' }, { status: 403, statusText: 'Forbidden' });
    render();
    expect(find('project-card')).toBeNull();
    expect(find('settings-error')?.textContent).toContain('Доступ закрыт.');
  });

  it('hides diagnostics without the settings capability even if a project is present', () => {
    const { find } = open(false);
    expect(find('project-diagnostics')).toBeNull();
  });
});
