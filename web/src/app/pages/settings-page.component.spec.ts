import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import Aura from '@primeuix/themes/aura';
import { providePrimeNG } from 'primeng/config';
import { provideAnimationsAsync } from '@angular/platform-browser/animations/async';
import { provideRouter } from '@angular/router';
import { SettingsPageComponent } from './settings-page.component';
import { SettingsViewDto } from '../models/settings.dto';
const empty: SettingsViewDto = { revision: 0, connections: [], projects: [], workers: [], allowedOrigins: ['https://gitlab.test'] };
describe('Managed settings UI', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [SettingsPageComponent], providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([]), provideAnimationsAsync(), providePrimeNG({ theme: { preset: Aura } })] }).compileComponents();
  });
  afterEach(() => TestBed.inject(HttpTestingController).verify());
  it('renders setup with zero projects and clears a submitted credential', () => {
    const fixture = TestBed.createComponent(SettingsPageComponent); fixture.detectChanges();
    const http = TestBed.inject(HttpTestingController); http.expectOne('/api/settings').flush(empty); fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Первоначальная настройка');
    fixture.componentInstance.connection = { name: 'GitLab', origin: 'https://gitlab.test', token: 'test-secret' };
    fixture.componentInstance.connect();
    expect(fixture.componentInstance.connection.token).toBe('');
    const request = http.expectOne('/api/settings/connections');
    expect(request.request.body.expectedRevision).toBe(0);
    request.flush({ ...empty, revision: 1, connections: [{ id: 'connection', name: 'GitLab', origin: 'https://gitlab.test', revision: 1, credentialConfigured: true }] });
    fixture.detectChanges(); expect(fixture.nativeElement.textContent).not.toContain('test-secret'); fixture.destroy();
  });
  it('finds projects by saved or current branch, name and GitLab ID without losing drafts or changing the team target', async () => {
    const fixture = TestBed.createComponent(SettingsPageComponent);
    fixture.detectChanges();
    const http = TestBed.inject(HttpTestingController);
    const definition = { name: 'Портал', baseBranch: 'release', gitlabProjectId: '44', connectionId: 'git',
      testCommand: 'npm test', lintCommand: 'npm run lint', maxFixAttempts: 2, timeoutSeconds: 60 };
    const settings: SettingsViewDto = {
      ...empty, revision: 1,
      connections: [{ id: 'git', name: 'GitLab', origin: 'https://gitlab.test', revision: 1, credentialConfigured: true }],
      projects: [
        { id: 'other', revision: 1, desired: { ...definition, name: 'Склад', baseBranch: 'dev', gitlabProjectId: '34' },
          enabled: false, status: 'draft' },
        { id: 'site', revision: 2, desired: definition, status: 'pending', enabled: true,
          active: { revision: 1, definition: { ...definition, baseBranch: 'main' }, cloneUrl: 'https://gitlab.test/team/site.git' } },
      ],
    };
    http.expectOne('/api/settings').flush(settings);
    fixture.detectChanges();
    await Promise.resolve();
    const search: HTMLInputElement = fixture.nativeElement.querySelector('[data-testid=settings-project-search]');
    const component = fixture.componentInstance;
    for (const query of ['ПОРТАЛ', ' main ', '44', 'release']) {
      search.value = query;
      search.dispatchEvent(new Event('input'));
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelectorAll('[data-testid=project-card]').length).toBe(1);
      expect(fixture.nativeElement.querySelector('[data-testid=settings-agents]').getAttribute('href')).toContain('project=site');
      expect(fixture.nativeElement.querySelector('[data-testid=create-for-project]')).toBeNull();
    }
    component.startProject(component.visibleProjects()[0]);
    component.project.name = 'Черновик';
    fixture.detectChanges();
    await Promise.resolve(); // NgModel updates the control's disabled state in a microtask.
    expect(search.disabled).toBeTrue();
    component.refresh();
    http.expectOne('/api/settings').flush({ ...settings, revision: 2 });
    fixture.detectChanges();
    expect(component.project.name).toBe('Черновик');
    expect(component.projectSearch()).toBe('release');
    expect(fixture.nativeElement.querySelector('[data-testid=settings-agents]')).toBeNull();
    fixture.destroy();
  });
  it('saves a preview independently of visual QA and drops hidden preview settings on disable', async () => {
    const fixture = TestBed.createComponent(SettingsPageComponent);
    fixture.detectChanges();
    const http = TestBed.inject(HttpTestingController);
    const desired = { name: 'Портал', baseBranch: 'main', gitlabProjectId: '44', connectionId: 'git',
      testCommand: 'npm test', lintCommand: 'npm run lint', maxFixAttempts: 2, timeoutSeconds: 60 };
    const settings: SettingsViewDto = {
      ...empty, revision: 1,
      connections: [{ id: 'git', name: 'GitLab', origin: 'https://gitlab.test', revision: 1, credentialConfigured: true }],
      projects: [{ id: 'site', revision: 1, desired, status: 'draft', enabled: false }],
    };
    http.expectOne('/api/settings').flush(settings);
    const component = fixture.componentInstance;
    component.startProject(settings.projects[0]);
    const render = async () => { fixture.detectChanges(); await Promise.resolve(); };
    const input = (name: string): HTMLInputElement => fixture.nativeElement.querySelector(`input[name="${name}"]`);
    const fill = (name: string, value: string) => {
      const field = input(name);
      field.value = value;
      field.dispatchEvent(new Event('input'));
    };
    await render();
    expect(input('previewDir')).toBeNull();
    input('premergeAcceptanceEnabled').click();
    await render();
    fill('previewDir', ' dist/site ');
    await render();
    expect(input('buildCommand').required).toBeTrue();
    fixture.nativeElement.querySelector('[data-testid=preview-build-command]').click();
    expect(input('buildCommand').closest('details')?.open).toBeTrue();
    fill('buildCommand', 'npm run build');
    fill('previewPath', ' /docs ');
    component.saveProject();
    const save = http.expectOne('/api/settings/projects/site');
    const enabled = { ...desired, buildCommand: 'npm run build', previewDir: 'dist/site', previewPath: '/docs', premergeAcceptanceEnabled: true };
    expect(save.request.body.definition).toEqual(enabled);
    save.flush({ ...settings, revision: 2, projects: [{ ...settings.projects[0], desired: enabled }] });
    await render();
    component.startProject(component.visibleProjects()[0]);
    await render();
    expect(input('previewPath').value).toBe('/docs');
    input('premergeAcceptanceEnabled').click();
    await render();
    expect(input('buildCommand').required).toBeFalse();
    component.saveProject();
    const disable = http.expectOne('/api/settings/projects/site');
    expect(disable.request.body.definition).toEqual({ ...desired, buildCommand: 'npm run build', premergeAcceptanceEnabled: false });
    disable.flush({ ...settings, revision: 3 });
    fixture.destroy();
  });
  it('keeps the editing revision when another refresh observes a newer version', () => {
    const fixture = TestBed.createComponent(SettingsPageComponent); fixture.detectChanges();
    const http = TestBed.inject(HttpTestingController); http.expectOne('/api/settings').flush(empty);
    const component = fixture.componentInstance; component.startProject();
    component.refresh(); http.expectOne('/api/settings').flush({ ...empty, revision: 3 });
    component.saveProject();
    const request = http.expectOne('/api/settings/projects'); expect(request.request.body.expectedRevision).toBe(0);
    request.flush({ error: 'Настройки изменились' }, { status: 409, statusText: 'Conflict' });
    expect(component.editing()).toBeTrue(); expect(component.error()).toContain('изменились'); fixture.destroy();
  });
  it('removes loaded settings after access is denied', () => {
    const fixture = TestBed.createComponent(SettingsPageComponent); fixture.detectChanges();
    const http = TestBed.inject(HttpTestingController); http.expectOne('/api/settings').flush(empty);
    fixture.componentInstance.refresh(); http.expectOne('/api/settings').flush({ error: 'denied' }, { status: 403, statusText: 'Forbidden' });
    expect(fixture.componentInstance.view()).toBeUndefined(); fixture.destroy();
  });
  it('pins the agent edit revision and clears the token before the response', () => {
    const fixture = TestBed.createComponent(SettingsPageComponent);
    fixture.detectChanges();
    const http = TestBed.inject(HttpTestingController);
    const agents = { independentReviewerEnabled: false, telegramEnabled: false, adminIds: '', taskCreationEnabled: false, projectManagerEnabled: false,
      memoryEnabled: false, selfImprovementRepository: '', ctoEnabled: false, ctoAdminId: '', ctoTime: '09:00',
      ctoTimeZone: 'UTC', ctoUseCodex: false, botCredentialConfigured: false, status: 'ready' };
    http.expectOne('/api/settings').flush({ ...empty, agents });
    const component = fixture.componentInstance;
    component.editAgents();
    component.agents!.telegramEnabled = true;
    component.agents!.adminIds = '42';
    component.botToken = 'test-secret';
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Токен бота');
    component.refresh();
    http.expectOne('/api/settings').flush({ ...empty, agents, revision: 1 });
    component.saveAgents();
    expect(component.botToken).toBe('');
    const request = http.expectOne('/api/settings/agents');
    expect(request.request.method).toBe('PUT');
    expect(request.request.body.expectedRevision).toBe(0);
    expect(request.request.body.botToken).toBe('test-secret');
    request.flush({ error: 'Настройки изменились' }, { status: 409, statusText: 'Conflict' });
    expect(component.agents?.adminIds).toBe('42');
    fixture.destroy();
  });
});
