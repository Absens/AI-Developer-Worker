import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { provideAnimationsAsync } from '@angular/platform-browser/animations/async';
import { MessageService } from 'primeng/api';
import { of } from 'rxjs';
import { SessionService } from '../services/session.service';
import { developerSession, projectGoal, projectGoalDetail, proposedTask, readyTaskDetail } from '../testing/human-api.fixtures';
import { GoalDetailPageComponent } from './goal-detail-page.component';
import { ProposalsPageComponent } from './proposals-page.component';

describe('Project planning flow', () => {
  let http: HttpTestingController;
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [GoalDetailPageComponent, ProposalsPageComponent],
      providers: [
        provideHttpClient(), provideHttpClientTesting(), provideRouter([]), provideAnimationsAsync(), MessageService,
        { provide: ActivatedRoute, useValue: {
          snapshot: { paramMap: convertToParamMap({ goalId: projectGoal.id }), queryParamMap: convertToParamMap({}) },
          queryParamMap: of(convertToParamMap({})),
        } },
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
    TestBed.inject(SessionService).load();
    http.expectOne('/api/session').flush(developerSession);
  });

  afterEach(() => http.verify());

  it('links the pending task from its goal with the matching repository preselected', () => {
    const fixture = TestBed.createComponent(GoalDetailPageComponent);
    fixture.detectChanges();
    http.expectOne('/api/project-goals/' + projectGoal.id).flush({
      ...projectGoalDetail, goal: { ...projectGoal, status: 'active' }, linkedTasks: [proposedTask],
    });
    fixture.detectChanges();
    const link = fixture.nativeElement.querySelector('[data-testid=goal-review-proposals]') as HTMLAnchorElement;
    const url = new URL(link.href);
    expect(url.searchParams.get('focus')).toBe(proposedTask.id);
    expect(url.searchParams.get('repositoryName')).toBe(projectGoal.repositoryName);
  });

  it('keeps approval disabled for whitespace and links to the reviewed task after the pending list refreshes', () => {
    const fixture = TestBed.createComponent(ProposalsPageComponent);
    fixture.detectChanges();
    http.expectOne(req => req.url === '/api/proposals').flush({ proposals: [proposedTask] });
    fixture.detectChanges();
    const page: HTMLElement = fixture.nativeElement;
    page.querySelector<HTMLButtonElement>('[data-testid^=proposal-approve-]')!.click();
    fixture.detectChanges();
    const input = page.querySelector<HTMLTextAreaElement>('[data-testid=proposal-reason]')!;
    const confirm = page.querySelector<HTMLButtonElement>('[data-testid=proposal-confirm]')!;
    input.value = '    ';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(confirm.disabled).toBeTrue();
    input.value = 'Есть критерии приёмки';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    confirm.click();
    http.expectOne('/api/tasks/' + proposedTask.id + '/commands/approve-proposal')
      .flush({ task: { ...readyTaskDetail.task, id: proposedTask.id } });
    http.expectOne(req => req.url === '/api/proposals').flush({ proposals: [] });
    fixture.detectChanges();
    expect(page.querySelector('#proposal-result-link')?.getAttribute('href')).toContain(proposedTask.id);
    expect(page.textContent).toContain('Новых предложений нет');
  });
});
