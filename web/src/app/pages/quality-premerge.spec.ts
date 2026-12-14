import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { fakeAsync, TestBed, tick } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { QualityPreviewComponent } from '../components/quality-preview.component';
import { PremergeReview, Report } from '../models/quality.dto';
import { SessionService } from '../services/session.service';
import { QualityCenterComponent } from './quality-center.component';

const version = {
  expectedRevisionNumber: 3, expectedUpdatedAt: '2026-12-14T08:12:07.000Z',
  expectedCommit: 'ab'.repeat(20), expectedValidationId: 'validation-2', expectedMergeRequestIid: 54,
};
const mr: PremergeReview = {
  commit: version.expectedCommit, validationId: version.expectedValidationId, iid: 54, targetBranch: 'main',
  canApprove: true, canRework: true, approved: false, released: false,
  criteria: [
    { id: 'C1', text: 'Есть скидка', status: 'passed', check: 'Пересчитать', gate: 'tests', evidence: 'Есть тест' },
    { id: 'C2', text: 'Описание', status: 'manual', check: 'Прочитать текст', evidence: '' },
    { id: 'C3', text: 'На телефоне', status: 'manual', check: 'Проверить вёрстку', evidence: '' },
  ],
};
const task: Report = {
  id: 'TEST-1', title: 'Проверить корзину', repository: 'shop', status: 'review', premergePending: true,
  updatedAt: version.expectedUpdatedAt, state: 'attention', revision: 3, canAccept: false, canRework: false, risk: 'low',
  fixes: 0, criteria: [], summary: '', reasons: [], attempts: [], reviews: [], usage: [], premerge: mr,
};
const preview = { available: true, path: '/cart', expiresAt: '2099-01-01T10:00:00Z' };
const base = '/api/quality/TEST-1';
const endpoint = base + '/preview';

describe('Pre-merge acceptance', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [QualityCenterComponent, QualityPreviewComponent],
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([])],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  function open(premerge = mr, service = 'human') {
    TestBed.inject(SessionService).load();
    http.expectOne('/api/session').flush({ user: { service }, capabilities: { canReadTasks: true, canAcceptTask: true } });
    const fixture = TestBed.createComponent(QualityCenterComponent);
    http.expectOne('/api/quality').flush({ tasks: [], limited: false });
    const component = fixture.componentInstance;
    component.id.set(task.id);
    component.report.set({ ...task, premerge });
    fixture.detectChanges();
    return { fixture, component, host: fixture.nativeElement as HTMLElement };
  }

  it('pins approval to the displayed publication and rejects missing manual checks', () => {
    const { component } = open();
    component.mark('C1', true);
    component.mark('C3', true);
    component.choose('approve');
    expect(component.decision()).toBeNull();
    component.mark('C2', true);
    component.choose('approve');
    component.reason = '  ';
    component.confirm();
    component.reason = 'Проверены оба экрана';
    component.mark('C2', false);
    component.confirm();
    http.expectNone(base + '/approve');
    component.mark('C2', true);
    component.confirm();
    const request = http.expectOne(base + '/approve');
    expect(request.request.body).toEqual({ ...version, reason: 'Проверены оба экрана', confirmedCriteria: ['C2', 'C3'] });
    request.flush({ error: 'Версия изменилась' }, { status: 409, statusText: 'Conflict' });
    component.confirm();
    http.expectNone(base + '/approve');
    component.refresh();
    http.expectOne(base).flush(task);
    expect(component.confirmed()).toEqual([]);
    expect(component.decision()).toBeNull();
  });

  it('allows rework but blocks approval on failed evidence', () => {
    const { component, host } = open({ ...mr, criteria: [{ ...mr.criteria[0], status: 'failed' }] });
    expect(host.querySelector('#quality-approve')).toBeNull();
    component.choose('approve');
    expect(component.decision()).toBeNull();
    component.choose('rework');
    component.reason = 'Проверьте расчёт';
    component.confirm();
    const request = http.expectOne(base + '/rework');
    expect(request.request.body).toEqual({ ...version, reason: 'Проверьте расчёт', confirmedCriteria: [] });
    request.flush({ taskId: task.id });
    http.expectOne(base).flush({ ...task, status: 'ready', premerge: undefined });
  });

  for (const service of ['agent', 'anonymous']) {
    it('does not expose a decision or a preview for ' + service + ' even with elevated capabilities', () => {
      const { host, component } = open({ ...mr, preview }, service);
      expect(host.querySelector('app-quality-preview, #quality-approve, #quality-rework')).toBeNull();
      component.choose('rework');
      expect(component.decision()).toBeNull();
    });
  }

  it('refuses to open an expired build or approve it from an old report', () => {
    const { host } = open({ ...mr, preview: { ...preview, expiresAt: '2000-01-01T00:00:00Z' } });
    expect(host.querySelector('[data-testid=preview-open], #quality-approve')).toBeNull();
    expect(host.textContent).toContain('Срок просмотра истёк');
    http.expectNone(endpoint);
  });

  it('revokes an open confirmation when the preview expires', fakeAsync(() => {
    const expiresAt = new Date(Date.now() + 1000).toISOString();
    const { host, fixture, component } = open({ ...mr, preview: { ...preview, expiresAt } });
    component.mark('C2', true);
    component.mark('C3', true);
    component.choose('approve');
    component.reason = 'Проверено';
    fixture.detectChanges();
    tick(1000);
    fixture.detectChanges();
    expect(host.querySelector('[role=alert]')?.textContent).toContain('Срок просмотра истёк');
    component.confirm();
    http.expectNone(base + '/approve');
    fixture.destroy();
  }));

  it('serializes a user action with an automatic snapshot and closes before signing', fakeAsync(() => {
    const { host, component, fixture } = open({ ...mr, preview });
    const frame = { sessionId: 'original', width: 1440, height: 900, image: 'data:image/jpeg;base64,abc' };
    host.querySelector<HTMLButtonElement>('[data-testid=preview-open]')!.click();
    http.expectOne(endpoint).flush(frame);
    fixture.detectChanges();
    tick(800);
    const refresh = http.expectOne(endpoint);
    expect(refresh.request.body.action).toBe('refresh');
    host.querySelector<HTMLButtonElement>('[data-testid=preview-down]')!.click();
    http.expectNone(endpoint);
    refresh.flush(frame);
    const scroll = http.expectOne(endpoint);
    expect(scroll.request.body).toEqual({ ...version, action: 'scroll', deltaY: 400, sessionId: 'original' });
    scroll.flush(frame);
    component.mark('C2', true);
    component.mark('C3', true);
    component.choose('approve');
    fixture.detectChanges();
    const close = http.expectOne(endpoint);
    expect(close.request.body).toEqual({ ...version, action: 'close', sessionId: 'original' });
    close.flush({ closed: true });
    tick(800);
    http.expectNone(endpoint);
    fixture.destroy();
  }));

  it('closes a browser if its first frame arrives after navigating away', () => {
    const { host, fixture } = open({ ...mr, preview });
    host.querySelector<HTMLButtonElement>('[data-testid=preview-open]')!.click();
    const request = http.expectOne(endpoint);
    expect(request.request.body).toEqual({ ...version, action: 'open', viewport: jasmine.any(String) });
    fixture.destroy();
    request.flush({ sessionId: 'late', width: 1440, height: 900, image: 'data:image/jpeg;base64,abc' });
    const close = http.expectOne(endpoint);
    expect(close.request.body).toEqual({ ...version, action: 'close', sessionId: 'late' });
    close.flush({ closed: true });
  });
});
