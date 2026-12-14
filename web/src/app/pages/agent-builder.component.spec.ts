import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { ProjectDefinitionDto, SettingsViewDto } from '../models/settings.dto';
import { SessionService } from '../services/session.service';
import { AgentBuilderComponent } from './agent-builder.component';

const desired: ProjectDefinitionDto = {
  name: 'Проект', baseBranch: 'release', gitlabProjectId: '4', connectionId: 'gitlab',
  testCommand: 'npm test', lintCommand: 'npm run lint', model: 'default', maxFixAttempts: 2,
  timeoutSeconds: 100, securityScanCommand: '[redacted]', tokenBudget: 50000,
};
const settings: SettingsViewDto = {
  revision: 45, workers: [], allowedOrigins: [], connections: [],
  projects: [{ id: 'alpha', revision: 9, enabled: true, status: 'pending', desired }],
};

describe('Agent builder', () => {
  let http: HttpTestingController;
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [AgentBuilderComponent],
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([])],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  function open(allowed = true) {
    TestBed.inject(SessionService).load();
    http.expectOne('/api/session').flush({ capabilities: { canManageSettings: allowed } });
    const fixture = TestBed.createComponent(AgentBuilderComponent);
    fixture.detectChanges();
    if (allowed) http.expectOne('/api/settings').flush(settings);
    fixture.detectChanges();
    return fixture;
  }

  it('does not request settings without the administration capability', () => {
    const fixture = open(false);
    expect(fixture.nativeElement.querySelector('[data-testid=agents-save]')).toBeNull();
    http.expectNone('/api/settings');
  });

  it('saves only the team against the settings revision, preserving the draft on conflict', () => {
    const fixture = open();
    const component = fixture.componentInstance;
    component.team.set(true);
    component.template = 'backend';
    component.add();
    component.update({ model: 'm/v1', budget: '500', instructions: 'Проверить API\nи тесты', paths: 'src/\nREADME.md' });
    component.save();
    const save = http.expectOne('/api/settings/projects/alpha/team');
    expect(save.request.method).toBe('PUT');
    expect(save.request.body).toEqual({ expectedRevision: 45, teamModeEnabled: true,
      agentProfiles: [jasmine.objectContaining({ id: 'backend', model: 'm/v1', budget: 500, instructions: 'Проверить API\nи тесты', writePaths: ['src/', 'README.md'] })],
    });
    save.flush({error: 'Конфликт'}, {status:409, statusText:'Conflict'});
    expect(component.conflict()).toBeTrue();
    expect(component.current().budget).toBe('500');
    expect(component.dirty()).toBeTrue();
    component.save();
    http.expectNone('/api/settings/projects/alpha/team');
    spyOn(window, 'confirm').and.returnValue(false);
    expect(component.canLeave()).toBeFalse();
    component.reload();
    http.expectNone('/api/settings');
  });

  it('validates paths, execution budgets, unique IDs and activation before sending', () => {
    const component = open().componentInstance;
    component.add();
    for (const paths of ['../test', 'src/.env.development', 'auth.json', 'src/*.ts', '*\nsrc/', 'src/.git/', 'x//y', '/tmp/', 'src/\nsrc/']) {
      component.update({paths});
      expect(component.validation()).withContext(paths).toBeTruthy();
    }
    component.update({paths: '*', budget: '1.2'});
    expect(component.validation()).toContain('Бюджет');
    component.update({budget:'', enabled:false});
    expect(component.validation()).toContain('исполнителя');
    component.update({enabled:true});
    component.add(component.current());
    expect(component.current().id).toBe('frontend-2');
    expect(component.current().enabled).toBeFalse();
    component.update({id:'frontend'});
    expect(component.validation()).toContain('уникальным');
    component.deleting = true;
    component.remove();
    expect(component.validation()).toBe('');
    expect(component.drafts().length).toBe(1);
  });

  it('focuses the selected draft and returns to the template when the last agent is removed', async () => {
    const fixture = open();
    const component = fixture.componentInstance;
    const page: HTMLElement = fixture.nativeElement;
    const renderFrame = async () => {
      fixture.detectChanges();
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    };
    component.add();
    component.update({ name: 'Профиль A' });
    component.add();
    component.update({ name: 'Профиль Б' });
    await renderFrame();
    const first = page.querySelector<HTMLButtonElement>('[data-testid=agent-0]')!;
    first.focus();
    first.click();
    await renderFrame();
    expect(document.activeElement).toBe(page.querySelector('#agent-name'));
    expect(component.current().name).toBe('Профиль A');
    expect(component.drafts()[1].name).toBe('Профиль Б');
    for (let i = 0; i < 2; i++) {
      component.deleting = true;
      component.remove();
      await renderFrame();
    }
    expect(document.activeElement).toBe(page.querySelector('#agent-template'));
    expect(component.dirty()).toBeFalse();
  });

  it('keeps planner and reviewer read-only, with one active profile per role', () => {
    const component = open().componentInstance;
    component.template = 'reviewer';
    component.add();
    component.add();
    expect(component.current().enabled).toBeFalse();
    component.update({enabled:true});
    expect(component.validation()).toContain('один профиль');
    component.update({role:'planner',paths:'*'});
    component.save();
    const save = http.expectOne('/api/settings/projects/alpha/team');
    expect(save.request.body.agentProfiles.map((p: {writePaths:string[]}) => p.writePaths)).toEqual([[],[]]);
    const {teamModeEnabled, agentProfiles} = save.request.body;
    save.flush({...settings, revision:46, projects:[{...settings.projects[0], desired:{...desired, teamModeEnabled, agentProfiles}}]});
    expect(component.dirty()).toBeFalse();
    expect(component.selected()?.status).toBe('pending');
  });
});
