import { Routes } from '@angular/router';

import { QueuePageComponent } from './pages/queue-page.component';
import { TaskDetailPageComponent } from './pages/task-detail-page.component';
import { NotFoundPageComponent } from './pages/not-found-page.component';

const qualityCenter = () => import('./pages/quality-center.component').then(m => m.QualityCenterComponent);

export const routes: Routes = [
  { path: '', component: QueuePageComponent, title: 'Очередь задач' },
  { path: 'new', title: 'Новая задача',
    loadComponent: () => import('./pages/create-task-page.component').then(m => m.CreateTaskPageComponent) },
  { path: 'proposals', title: 'Предложения',
    loadComponent: () => import('./pages/proposals-page.component').then(m => m.ProposalsPageComponent) },
  { path: 'command-center', title: 'AI-команда',
    loadComponent: () => import('./pages/command-center.component').then(m => m.CommandCenterComponent) },
  { path: 'workspace', title: 'Обсуждения · AI Workspace',
    loadComponent: () => import('./pages/workspace.component').then(m => m.WorkspaceComponent) },
  { path: 'quality', loadComponent: qualityCenter, title: 'Приёмка · AI Quality Center' },
  { path: 'quality/:taskId', loadComponent: qualityCenter, title: 'Отчёт о качестве' },
  { path: 'operations', title: 'Операции',
    loadComponent: () => import('./pages/operations-page.component').then(m => m.OperationsPageComponent) },
  { path: 'goals', title: 'Цели проекта',
    loadComponent: () => import('./pages/goals-page.component').then(m => m.GoalsPageComponent) },
  { path: 'goals/:goalId', title: 'Цель проекта',
    loadComponent: () => import('./pages/goal-detail-page.component').then(m => m.GoalDetailPageComponent) },
  {
    path: 'agents', title: 'Конструктор агентов',
    loadComponent: () => import('./pages/agent-builder.component').then(m => m.AgentBuilderComponent),
    canDeactivate: [(page: import('./pages/agent-builder.component').AgentBuilderComponent) => page.canLeave()],
  },
  { path: 'settings', title: 'Настройки и проекты',
    loadComponent: () => import('./pages/settings-page.component').then(m => m.SettingsPageComponent) },
  { path: ':taskId', component: TaskDetailPageComponent, title: 'Задача' },
  { path: '**', component: NotFoundPageComponent, title: 'Страница не найдена' },
];
