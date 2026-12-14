import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Summary } from '../models/quality.dto';
import { SessionService } from '../services/session.service';
import { QualityCenterComponent } from './quality-center.component';

const task: Summary = {
  id: 'TEST-1', title: 'Проверить корзину', repository: 'shop', status: 'human_testing',
  updatedAt: '2026-12-14T08:12:07.000Z', state: 'ready',
};

describe('Quality center', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [QualityCenterComponent],
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([])],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
    TestBed.inject(SessionService).load();
    http.expectOne('/api/session').flush({ capabilities: { canReadTasks: true, canAcceptTask: true } });
  });
  afterEach(() => http.verify());

  it('puts manual checks first while preserving order within groups and filter counts', () => {
    const component = TestBed.createComponent(QualityCenterComponent).componentInstance;
    http.expectOne('/api/quality').flush({ tasks: [
      { ...task, id: 'TEST-3', status: 'done', state: 'accepted' },
      { ...task, id: 'TEST-2', state: 'blocked' }, task,
    ], limited: false });
    expect(component.tasks().map(t => t.id)).toEqual(['TEST-2', 'TEST-1', 'TEST-3']);
    component.state.set('ready');
    expect(component.tasks()).toEqual([task]);
    expect(component.cards().find(c => c.state === 'blocked')?.count).toBe(1);
  });

  it('returns focus to the decision button on Escape without submitting the draft', async () => {
    const fixture = TestBed.createComponent(QualityCenterComponent);
    http.expectOne('/api/quality').flush({ tasks: [], limited: false });
    const component = fixture.componentInstance;
    component.id.set(task.id);
    component.report.set({
      ...task, revision: 1, canAccept: true, canRework: true, risk: 'low', fixes: 0,
      criteria: [], summary: '', reasons: [], attempts: [], reviews: [], usage: [],
    });
    fixture.detectChanges();
    const page: HTMLElement = fixture.nativeElement;
    page.querySelector<HTMLButtonElement>('#quality-accept')!.click();
    fixture.detectChanges();
    component.reason = 'Черновик';
    page.querySelector('#quality-reason')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    expect(component.decision()).toBeNull();
    expect(component.reason).toBe('');
    expect(document.activeElement).toBe(page.querySelector('#quality-accept'));
  });
});
