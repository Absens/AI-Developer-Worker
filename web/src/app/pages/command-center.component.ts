import { Component, computed, DestroyRef, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { interval, Subscription } from 'rxjs';
import { ApiClient } from '../services/api-client.service';
import { SessionService } from '../services/session.service';
import { formatDate, statusLabel } from '../utils/task-ui';

interface Task {
  id: string; title: string; project: string; status: string; priority?: string;
  worker?: string; agents: string[]; request?: string; fixes: number;
}
interface Entry { id: string; time: string; taskId: string; kind: string; message: string }
interface Usage {
  agent: string; model: string; project: string; taskId: string; calls: number; completed: number;
  unknown: number; input: number; cached: number; output: number; milliseconds: number;
}
interface Snapshot {
  tasks: Task[]; projects: {id: string; name: string}[]; feed: Entry[]; decisions: Entry[];
  usage: Usage[]; limited: boolean; generatedAt: string;
}
interface Rule { id: string; title: string; instruction: string; state: string; scope: string }
type Group = 'agent' | 'model' | 'project' | 'taskId';
type Rate = { input: number | null; cached: number | null; output: number | null };
const number = new Intl.NumberFormat('ru-RU');
const usd = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'USD', maximumFractionDigits: 5 });

export function estimate(row: Usage, rate?: Rate): number | undefined {
  if (row.unknown || !rate || [rate.input, rate.cached, rate.output].some(v => v == null || !Number.isFinite(v) || v < 0)) return undefined;
  return ((row.input - row.cached) * rate.input! + row.cached * rate.cached! + row.output * rate.output!) / 1e6;
}

@Component({
  selector: 'app-command-center',
  imports: [FormsModule, RouterLink],
  templateUrl: './command-center.component.html',
  styleUrl: './command-center.component.scss',
})
export class CommandCenterComponent {
  private readonly api = inject(ApiClient);
  private readonly session = inject(SessionService);
  private readonly destroy = inject(DestroyRef);
  private request?: Subscription;
  private memoryRequest?: Subscription;
  readonly operator = computed(() => !!this.session.session()?.capabilities['canHold']);
  readonly admin = computed(() => this.session.session()?.role === 'admin');
  readonly snapshot = signal<Snapshot | null>(null);
  readonly rules = signal<Rule[]>([]);
  readonly error = signal('');
  readonly feedback = signal('');
  readonly memoryError = signal('');
  readonly busy = signal(false);
  readonly tab = signal('Работа');
  readonly filter = signal('');
  readonly group = signal<Group>('model');
  readonly rates = signal(new Map<string, Rate>());
  readonly groups: [Group,string][] = [['model','Модели'],['agent','Агенты'],['project','Проекты'],['taskId','Задачи']];
  readonly status = statusLabel;
  readonly date = formatDate;
  readonly num = number.format;
  readonly money = usd.format;
  repository = '';
  days = 7;
  auto = true;
  pending = signal<{task: Task; action: string; label: string} | null>(null);
  value = '';
  readonly tasks = computed(() => this.snapshot()?.tasks ?? []);
  readonly active = computed(() => this.tasks().filter(t => t.worker));
  readonly agents = computed(() => this.active().reduce((n,t) => n + t.agents.length, 0));
  readonly visible = computed(() => this.tasks().filter(t => {
    switch (this.filter()) {
      case 'active': return !!t.worker;
      case 'attention': return ['failed','awaiting_human','blocked','human_testing'].includes(t.status);
      case 'ready': return t.status === 'ready';
      default: return true;
    }
  }).sort((a,b) => Number(!!b.worker) - Number(!!a.worker)));
  readonly usage = computed(() => this.snapshot()?.usage ?? []);
  readonly models = computed(() => [...new Set(this.usage().map(u => u.model))]);
  readonly totals = computed(() => {
    const rows = this.usage();
    return {
      calls: rows.reduce((n,r) => n + r.calls, 0), unknown: rows.reduce((n,r) => n + r.unknown, 0),
      volume: rows.reduce((n,r) => n + r.input + r.output, 0),
      completed: rows.reduce((n,r) => n + r.completed, 0),
      fixes: this.tasks().reduce((n,t) => n + t.fixes, 0),
    };
  });
  readonly breakdown = computed(() => {
    const sums = new Map<string,{name:string; volume:number; calls:number; completed:number; ms:number; cost:number; partial:boolean}>();
    for (const u of this.usage()) {
      const key = this.group() === 'agent' ? u.agent.split('/')[0] : u[this.group()];
      const item = sums.get(key) ?? {name:key, volume:0, calls:0, completed:0, ms:0, cost:0, partial:false};
      item.volume += u.input + u.output;
      item.calls += u.calls;
      item.completed += u.completed;
      item.ms += u.milliseconds;
      const price = estimate(u, this.rates().get(u.model));
      if (price == null) item.partial = true;
      else item.cost += price;
      sums.set(key,item);
    }
    return [...sums.values()].sort((a,b) => b.volume - a.volume);
  });

  constructor() {
    this.refresh();
    interval(15000).pipe(takeUntilDestroyed()).subscribe(() => {
      if (this.auto && !document.hidden && !this.busy() && this.request?.closed) this.refresh();
    });
  }

  refresh(reset = false) {
    this.request?.unsubscribe();
    if (reset) {
      this.pending.set(null);
      this.snapshot.set(null);
      this.feedback.set('');
      if (this.tab() === 'Память') this.loadRules();
    }
    this.request = this.api.get<Snapshot>('/command-center?days=' + this.days + '&repository=' + encodeURIComponent(this.repository))
      .pipe(takeUntilDestroyed(this.destroy)).subscribe({
        next: result => { this.snapshot.set(result); this.error.set(''); },
        error: err => this.error.set(err.message),
      });
  }
  count(...states: string[]) { return this.tasks().filter(t => states.includes(t.status)).length; }
  title(id: string) { return this.tasks().find(t => t.id === id)?.title ?? id; }
  project(id: string) { return this.snapshot()?.projects.find(p => p.id === id)?.name ?? (id || 'Без проекта'); }
  changeRate(model: string, field: keyof Rate, value: number | null) {
    const rates = new Map(this.rates());
    rates.set(model, {input:null, cached:null, output:null, ...rates.get(model), [field]:value});
    this.rates.set(rates);
  }
  choose(name: string) {
    this.tab.set(name);
    this.pending.set(null);
    this.feedback.set('');
    if (name === 'Память') this.loadRules();
  }
  ask(task: Task, action: string, label: string) {
    if (this.busy()) return;
    this.pending.set({task,action,label});
    this.feedback.set('');
    requestAnimationFrame(() => document.getElementById('agent-action')?.focus());
    this.value = action === 'priority' ? task.priority ?? 'normal' : '';
  }
  submit() {
    const op = this.pending();
    if (!op || this.busy()) return;
    this.busy.set(true);
    const { task, action } = op;
    const standard = ['hold','retry','resume','cancel'].includes(action);
    const path = standard ? '/tasks/' + encodeURIComponent(task.id) + '/commands/' + action : '/command-center/control';
    const body = standard ? { expectedStatus: task.status, reason: this.value.trim() } :
      { id: task.id, status: task.status, action, value: this.value.trim() };
    this.api.post(path,body).pipe(takeUntilDestroyed(this.destroy)).subscribe({
      next: () => {
        this.busy.set(false); this.pending.set(null);
        this.feedback.set(['pause','stop'].includes(action) ? 'Запрос отправлен. Дождитесь смены статуса.' : 'Изменения сохранены.');
        this.refresh();
      },
      error: err => { this.busy.set(false); this.feedback.set(err.message); },
    });
  }
  loadRules(rule?: Rule, action?: string) {
    this.memoryRequest?.unsubscribe();
    this.memoryError.set('');
    if (!rule) this.rules.set([]);
    if (!this.admin() || !this.repository) return;
    const path = '/command-center/lessons?repository=' + encodeURIComponent(this.repository);
    const call = rule ? this.api.post<unknown,{rules:Rule[]}>(path,{id:rule.id, action}) : this.api.get<{rules:Rule[]}>(path);
    this.memoryRequest = call.pipe(takeUntilDestroyed(this.destroy)).subscribe({
      next: data => this.rules.set(data.rules), error: err => this.memoryError.set(err.message),
    });
  }
}
