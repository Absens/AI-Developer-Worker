import { Component, HostListener, NgZone, OnChanges, OnDestroy, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { timeout } from 'rxjs';
import {
  PremergeReview, PremergeVersion, PreviewAction, PreviewFrame, PreviewKey, PreviewViewport,
} from '../models/quality.dto';
import { ApiClient } from '../services/api-client.service';
import { formatDate } from '../utils/task-ui';

type Session = { url: string; version: PremergeVersion; sessionId: string };

@Component({
  selector: 'app-quality-preview',
  imports: [FormsModule],
  templateUrl: './quality-preview.component.html',
  styleUrl: './quality-preview.component.scss',
})
export class QualityPreviewComponent implements OnChanges, OnDestroy {
  readonly taskId = input.required<string>();
  readonly version = input.required<PremergeVersion>();
  readonly preview = input.required<NonNullable<PremergeReview['preview']>>();
  readonly expired = output<void>();
  readonly deciding = input(false);
  private readonly api = inject(ApiClient);
  private readonly zone = inject(NgZone);
  private session?: Session;
  private generation = 0;
  private refreshing = false;
  private queued?: PreviewAction;
  private followUp?: ReturnType<typeof setTimeout>;
  private expires?: ReturnType<typeof setTimeout>;

  protected readonly frame = signal<PreviewFrame | null>(null);
  protected readonly available = signal(false);
  protected readonly pending = signal(false);
  protected readonly error = signal('');
  protected readonly inputError = signal('');
  protected readonly viewport = signal<PreviewViewport>(window.matchMedia('(max-width: 700px)').matches ? 'mobile' : 'desktop');
  protected readonly date = formatDate;
  protected readonly keys: PreviewKey[] = ['Tab', 'Enter', 'Backspace', 'Escape'];
  protected text = '';

  ngOnChanges(): void {
    this.close();
    this.error.set('');
    this.checkExpiry();
  }

  private checkExpiry(): void {
    clearTimeout(this.expires);
    const remaining = Date.parse(this.preview().expiresAt) - Date.now();
    const wasAvailable = this.available();
    this.available.set(this.preview().available && remaining > 0);
    if (!this.available()) {
      this.close();
      if (wasAvailable) this.expired.emit();
      return;
    }
    this.zone.runOutsideAngular(() => {
      this.expires = setTimeout(() => this.zone.run(() => this.checkExpiry()), Math.min(remaining, 2147483647));
    });
  }

  ngOnDestroy(): void {
    clearTimeout(this.expires);
    this.close();
  }

  protected selectViewport(viewport: PreviewViewport): void {
    if (this.pending() || viewport === this.viewport()) return;
    this.viewport.set(viewport);
    this.text = '';
    this.inputError.set('');
    if (this.session) this.send({ action: 'open', viewport });
  }

  private point(event: MouseEvent) {
    const frame = this.frame()!;
    const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const scale = (offset: number, size: number, pixels: number) =>
      Math.max(0, Math.min(pixels - 1, Math.floor(offset * pixels / size)));
    return {
      x: scale(event.clientX - bounds.left, bounds.width, frame.width),
      y: scale(event.clientY - bounds.top, bounds.height, frame.height),
    };
  }

  protected click(event: MouseEvent): void {
    if (event.detail === 0) this.send({ action: 'key', key: 'Enter' });
    else this.send({ action: 'click', ...this.point(event) });
  }

  protected wheel(event: WheelEvent): void {
    if (event.ctrlKey || !event.deltaY) return;
    event.preventDefault();
    const factor = event.deltaMode === 1 ? 18 : event.deltaMode === 2 ? this.frame()!.height : 1;
    const deltaY = Math.sign(event.deltaY) * Math.min(2000, Math.ceil(Math.abs(event.deltaY) * factor));
    this.send({ action: 'scroll', deltaY, ...this.point(event) });
  }

  protected type(): void {
    if (!this.text || !this.frame() || this.pending()) return;
    const text = this.text;
    this.text = '';
    // Only explicit test input is sent. Never forward typing from the host page.
    const sensitive = /(?:password|пароль|secret|токен|token|key|authorization|ключ)\s*["']?\s*[:=]|\bbearer\s+|\b(?:sk-|glpat-|gh[opusr]_|github_pat_)\S+|-----BEGIN .*KEY|[\x00-\x1f\x7f]/i;
    const credentialUrl = /https?:\/\/(?:[^/\s:@]+:[^@\s/]+@|hooks\.slack\.com\/services\/|api\.telegram\.org\/bot)/i;
    if (text.length > 500 || sensitive.test(text) || credentialUrl.test(text)) {
      this.inputError.set('Ввод отклонён. Используйте только тестовый текст без паролей, ключей и управляющих символов.');
      return;
    }
    this.inputError.set('');
    this.send({ action: 'type', text });
  }

  protected send(command: PreviewAction, background = false): void {
    if (this.deciding() || this.pending() || !this.available() || (command.action !== 'open' && !this.session)) return;
    clearTimeout(this.followUp);
    // Keep controls responsive during an automatic snapshot, but serialize server commands.
    if (this.refreshing) {
      this.queued = command;
      this.pending.set(true);
      return;
    }
    const url = '/quality/' + encodeURIComponent(this.taskId()) + '/preview';
    const version = this.version();
    const body = command.action === 'open' ? { ...version, ...command }
      : { ...version, sessionId: this.session!.sessionId, ...command };
    const generation = ++this.generation;
    this.refreshing = background;
    this.pending.set(!background);
    this.error.set('');
    // An open may finish after a route change. Release the late session too.
    this.api.post<typeof body, PreviewFrame | { closed: true }>(url, body).pipe(timeout(30000)).subscribe({
      next: frame => {
        if (generation !== this.generation) {
          if ('sessionId' in frame) this.release({ url, version, sessionId: frame.sessionId });
          return;
        }
        this.refreshing = false;
        this.pending.set(false);
        if ('closed' in frame || !frame.sessionId || !frame.image?.startsWith('data:image/jpeg;base64,') ||
            !(frame.width > 0 && frame.height > 0) || (command.action !== 'open' && frame.sessionId !== this.session?.sessionId)) {
          this.close();
          this.error.set('Кадр недоступен. Откройте просмотр заново.');
          return;
        }
        this.session = { url, version, sessionId: frame.sessionId };
        this.frame.set(frame);
        if (this.queued) {
          const queued = this.queued;
          this.queued = undefined;
          this.send(queued);
        } else if (command.action !== 'refresh') {
          this.followUp = setTimeout(() => this.send({ action: 'refresh' }, true), 800);
        }
      },
      error: (error: Error) => {
        if (generation !== this.generation) return;
        this.refreshing = false;
        this.pending.set(false);
        this.close();
        this.error.set(error.name === 'TimeoutError' ? 'Сервер не ответил вовремя. Повторите попытку.' : error.message);
      },
    });
  }

  private release({ url, version, sessionId }: Session): void {
    this.api.post(url, { ...version, sessionId, action: 'close' }).pipe(timeout(10000)).subscribe({ error: () => {} });
  }

  @HostListener('window:pagehide')
  protected close(): void {
    this.generation++;
    clearTimeout(this.followUp);
    // Busy sessions refuse concurrent commands. Release them when their pending frame arrives.
    if (this.session && !this.pending() && !this.refreshing) this.release(this.session);
    this.refreshing = false;
    this.queued = undefined;
    this.session = undefined;
    this.frame.set(null);
    this.pending.set(false);
    this.inputError.set('');
    this.text = '';
  }
}
