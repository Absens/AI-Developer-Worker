import { Component, DestroyRef, effect, ElementRef, inject, signal, untracked, viewChild } from '@angular/core';
import { HttpClient, HttpEventType } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { interval, Subscription } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { SessionService } from '../services/session.service';
import { ApiClient } from '../services/api-client.service';
import { RepositoryDirectoryService } from '../services/repository-directory.service';
import { TaskCommandService } from '../services/task-command.service';
import { formatDate, statusLabel } from '../utils/task-ui';

interface Turn {
  question: string; answer: string; time: string; model: string; file?: string;
  usage?: { input: number; cachedInput: number; output: number };
}
interface View {
  threads: {id: string; title: string; time: string}[];
  chat?: {id: string; taskId?: string; plan?: string; turns: Turn[]};
  activity?: {status: string; revision: number; agents: string[]; worker?: string;
    feed: {id: string; message: string; kind: string; time: string}[]};
}
interface Rate { input: number | null; cached: number | null; output: number | null }

@Component({
  selector: 'app-workspace',
  imports: [FormsModule, RouterLink],
  templateUrl: './workspace.component.html',
  styleUrl: './workspace.component.scss',
})
export class WorkspaceComponent {
  readonly session = inject(SessionService);
  readonly directory = inject(RepositoryDirectoryService);
  private readonly commands = inject(TaskCommandService);
  private readonly api = inject(ApiClient);
  private readonly http = inject(HttpClient);
  private request?: Subscription;
  private refresh?: Subscription;
  readonly view = signal<View>({threads: []});
  readonly busy = signal(false);
  readonly progress = signal('');
  readonly error = signal('');
  readonly status = statusLabel;
  readonly date = formatDate;
  readonly message = viewChild<ElementRef<HTMLTextAreaElement>>('composerInput');
  focusComposer(): void { this.message()?.nativeElement.focus(); }
  repository = '';
  question = '';
  plan = '';
  reason = '';
  editing = false;
  deleting = false;
  file?: { name: string; text?: string; data?: string };
  rates = new Map<string, Rate>();
  private generation = 0;

  constructor() {
    effect(() => {
      const session = this.session.session();
      const options = this.directory.options();
      untracked(() => this.select(session?.capabilities['canUseWorkspace'] ? options[0]?.id || '' : ''));
    });
    interval(5000).pipe(takeUntilDestroyed()).subscribe(() => {
      const id = this.view().chat?.id;
      if (!id || !this.view().chat?.taskId || document.hidden || this.busy() || this.refresh && !this.refresh.closed) return;
      this.refresh = this.api.post<object,View>('/workspace', {action:'read', repository:this.repository, id})
        .subscribe({ next: v => {
            if (v.activity?.revision !== this.view().activity?.revision && this.reason) {
              this.reason = '';
              this.error.set('Ревизия изменилась. Проверьте результат ещё раз.');
            }
            this.view.update(old => ({ ...old, activity:v.activity }));
          },
          error: () => this.view.update(old => ({ ...old, activity:undefined })) });
    });
    inject(DestroyRef).onDestroy(() => { this.generation++; this.request?.unsubscribe(); this.refresh?.unsubscribe(); });
  }

  select(repo: string) {
    this.repository = repo;
    this.view.set({ threads: [] });
    this.open();
  }

  open(id?: string) {
    this.generation++;
    this.request?.unsubscribe();
    this.refresh?.unsubscribe();
    this.busy.set(false);
    this.question = this.plan = this.reason = '';
    this.file = undefined;
    this.editing = this.deleting = false;
    this.error.set('');
    this.progress.set('');
    this.view.update(v => ({ threads:v.threads }));
    if (this.repository) this.update('read', id);
  }

  update(action: 'approve'|'delete'|'read', id = this.view().chat?.id) {
    this.busy.set(true);
    this.refresh?.unsubscribe();
    this.error.set('');
    this.request = this.api.post<object,View>('/workspace', {
      action, id, repository:this.repository, version:this.view().chat?.turns.length || 0,
      plan:action === 'approve' ? this.plan : undefined,
    }).subscribe({
      next: v => {
        this.view.set(v);
        this.plan = '';
        this.editing = this.deleting = false;
        if (action === 'delete') { this.question = this.reason = ''; this.file = undefined; }
        this.busy.set(false);
      },
      error: e => this.fail(e.message),
    });
  }

  async attach(input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    this.file = undefined;
    this.error.set('');
    const generation = this.generation;
    if (file.size > 650000) return this.fail('Файл больше 650 КБ.');
    this.busy.set(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (generation !== this.generation) return;
      if (/\.(png|jpe?g)$/i.test(file.name)) {
        let raw = '';
        for (const byte of bytes) raw += String.fromCharCode(byte);
        this.file = { name:file.name, data:btoa(raw) };
      } else {
        const text = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
        if (text.length > 24000) return this.fail('В тексте больше 24 000 символов.');
        this.file = { name:file.name, text };
      }
      this.busy.set(false);
    } catch { if (generation === this.generation) this.fail('Нужен файл UTF-8, PNG или JPEG.'); }
  }

  send() {
    if (!this.question.trim() || this.busy()) return;
    const chat = this.view().chat;
    this.busy.set(true);
    this.error.set('');
    this.refresh?.unsubscribe();
    this.progress.set('Подключаюсь к Codex…');
    let offset = 0;
    this.request = this.http.post(this.session.apiPath() + '/workspace', {
      action:'send', repository:this.repository, id:chat?.id, version:chat?.turns.length || 0,
      question:this.question, file:this.file,
    }, { responseType:'text', observe:'events', reportProgress:true }).subscribe({
      next: event => {
        const done = event.type === HttpEventType.Response;
        const text = done ? event.body : event.type === HttpEventType.DownloadProgress ? event.partialText : '';
        if (text) {
          const end = text.lastIndexOf('\n') + 1;
          try {
            for (const line of text.slice(offset,end).split('\n').filter(Boolean)) {
              const data = JSON.parse(line);
              if (data.error) return this.fail(data.error);
              if (data.progress) this.progress.set(data.progress);
              if (data.result) {
                this.view.update(old => ({ ...data.result, activity:old.activity }));
                this.question = this.plan = '';
                this.file = undefined;
                this.busy.set(false);
                this.progress.set('');
              }
            }
            offset = end;
          } catch { return this.fail('Не удалось прочитать ответ. Обновите диалог.'); }
        }
        if (done && this.busy()) this.fail('Связь прервалась. Обновите историю.');
      },
      error: e => {
        try { this.fail(JSON.parse(e.error).error); }
        catch { this.fail('Нет связи. Проверьте историю перед повтором.'); }
      },
    });
  }

  accept() {
    const {chat, activity} = this.view();
    if (!chat?.taskId || activity?.status !== 'human_testing' || !this.reason.trim()) return;
    this.busy.set(true);
    this.refresh?.unsubscribe();
    this.request = this.commands.run(chat.taskId, 'accept-result', { expectedStatus:'human_testing',
      expectedRevisionNumber: activity.revision, reason:this.reason }).subscribe({
      next: () => { this.reason = ''; this.update('read',chat.id); }, error: e => this.fail(e.message),
    });
  }

  private fail(message: string) { this.error.set(message); this.busy.set(false); this.progress.set(''); }

  rate(model: string) {
    if (!this.rates.has(model)) this.rates.set(model,{ input:null, cached:null, output:null });
    return this.rates.get(model)!;
  }

  models() { return [...new Set(this.view().chat?.turns.map(t => t.model))]; }

  usage() {
    let count = 0, cost = 0, known = true, complete = true;
    for (const turn of this.view().chat?.turns ?? []) {
      const u = turn.usage;
      if (!u) { complete = known = false; continue; }
      count += u.input + u.output;
      const r = this.rate(turn.model);
      if ([r.input,r.cached,r.output].some(n => n == null || !Number.isFinite(n) || n < 0)) known = false;
      else cost += ((u.input-u.cachedInput)*r.input! + u.cachedInput*r.cached! + u.output*r.output!)/1e6;
    }
    return (complete ? '' : '≥ ') + count.toLocaleString('ru-RU') + ' токенов · ' +
      (known ? '≈ $' + cost.toFixed(5) : 'стоимость неизвестна');
  }
}
