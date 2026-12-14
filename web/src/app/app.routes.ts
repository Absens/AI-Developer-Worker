import { CommandCenterComponent } from './pages/command-center.component';
import { SettingsPageComponent } from './pages/settings-page.component';
import { Routes } from '@angular/router';

import { CreateTaskPageComponent } from './pages/create-task-page.component';
import { GoalDetailPageComponent } from './pages/goal-detail-page.component';
import { GoalsPageComponent } from './pages/goals-page.component';
import { NotFoundPageComponent } from './pages/not-found-page.component';
import { OperationsPageComponent } from './pages/operations-page.component';
import { ProposalsPageComponent } from './pages/proposals-page.component';
import { QueuePageComponent } from './pages/queue-page.component';
import { TaskDetailPageComponent } from './pages/task-detail-page.component';

const qualityCenter = () => import('./pages/quality-center.component').then(m => m.QualityCenterComponent);

export const routes: Routes = [
  { path: '', component: QueuePageComponent, title: 'Очередь задач' },
  { path: 'new', component: CreateTaskPageComponent, title: 'Новая задача' },
  { path: 'proposals', component: ProposalsPageComponent, title: 'Предложения' },
  { path: 'command-center', component: CommandCenterComponent, title: 'Центр управления' },
  { path: 'workspace', loadComponent: () => import('./pages/workspace.component').then(m => m.WorkspaceComponent), title: 'AI Workspace' },
  { path: 'quality', loadComponent: qualityCenter, title: 'AI Quality Center' },
  { path: 'quality/:taskId', loadComponent: qualityCenter, title: 'Отчёт о качестве' },
  { path: 'operations', component: OperationsPageComponent, title: 'Операции' },
  { path: 'goals', component: GoalsPageComponent, title: 'Цели проекта' },
  { path: 'goals/:goalId', component: GoalDetailPageComponent, title: 'Цель проекта' },
  {
    path: 'agents', title: 'Конструктор агентов',
    loadComponent: () => import('./pages/agent-builder.component').then(m => m.AgentBuilderComponent),
    canDeactivate: [(page: import('./pages/agent-builder.component').AgentBuilderComponent) => page.canLeave()],
  },
  { path: 'settings', component: SettingsPageComponent, title: 'Настройки и проекты' },
  { path: ':taskId', component: TaskDetailPageComponent, title: 'Задача' },
  { path: '**', component: NotFoundPageComponent, title: 'Страница не найдена' },
];
