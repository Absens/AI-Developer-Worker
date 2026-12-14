import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideAnimationsAsync } from '@angular/platform-browser/animations/async';
import { provideRouter } from '@angular/router';
import { MessageService } from 'primeng/api';
import { providePrimeNG } from 'primeng/config';
import Aura from '@primeuix/themes/aura';
import { SessionService } from '../services/session.service';
import { developerSession } from '../testing/human-api.fixtures';
import { CreateTaskPageComponent } from './create-task-page.component';

describe('Task creation input', () => {
  it('keeps commas in acceptance criteria and context while splitting tag lists', async () => {
    await TestBed.configureTestingModule({
      imports: [CreateTaskPageComponent],
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([]), provideAnimationsAsync('noop'), providePrimeNG({theme:{preset:Aura}}), MessageService],
    }).compileComponents();
    const http = TestBed.inject(HttpTestingController);
    TestBed.inject(SessionService).load();
    http.expectOne('/api/session').flush(developerSession);
    const fixture = TestBed.createComponent(CreateTaskPageComponent);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    const enter = (field: string, value: string) => {
      const control = host.querySelector<HTMLInputElement | HTMLTextAreaElement>('[data-testid="create-' + field + '"]')!;
      control.value = value;
      control.dispatchEvent(new Event('input', { bubbles: true }));
    };
    enter('title', 'Фильтр задач');
    enter('description', 'Фильтровать задачи по состоянию.');
    enter('acceptance', 'Показаны задачи, которые ждут ответа.\n\nФильтр можно сбросить.');
    enter('constraints', 'Сохранить формат API, включая коды ошибок.');
    enter('tags', 'web,frontend');
    fixture.detectChanges();
    host.querySelector<HTMLButtonElement>('[data-testid="create-ready"]')!.click();
    const request = http.expectOne('/api/tasks');
    expect(request.request.body).toEqual(jasmine.objectContaining({
      status: 'ready',
      acceptanceCriteria: ['Показаны задачи, которые ждут ответа.', 'Фильтр можно сбросить.'],
      constraints: ['Сохранить формат API, включая коды ошибок.'],
      tags: ['web', 'frontend'],
    }));
    request.flush({ error: 'Ошибка сервиса' }, { status: 503, statusText: 'Unavailable' });
    fixture.detectChanges();
    expect(host.querySelector('[data-testid="create-error"]')?.textContent).toContain('Ошибка сервиса');
    http.verify();
  });
});
