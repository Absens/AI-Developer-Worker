import { AgentProfileDto } from '../models/settings.dto';

export type Role = AgentProfileDto['role'];
export type ProfileDraft = Omit<AgentProfileDto, 'budget' | 'writePaths'> & { paths: string; budget: string };

export const templates: Record<Role, { name: string; icon: string; specialty: string; instructions: string; paths: string }> = {
  frontend: {
    name: 'Фронтенд', icon: 'pi-desktop', paths: 'web/',
    specialty: 'Интерфейс и доступность',
    instructions: 'Используй компоненты проекта. Проверь клавиатурную навигацию и узкие экраны.',
  },
  backend: {
    name: 'Бэкенд', icon: 'pi-server', paths: 'src/',
    specialty: 'API и работа с данными',
    instructions: 'Сохраняй совместимость API. Проверяй права доступа и обработку ошибок.',
  },
  qa: {
    name: 'Тестировщик', icon: 'pi-check-square', paths: 'tests/',
    specialty: 'Регрессионные тесты и граничные случаи',
    instructions: 'Покрой критерии приёмки. Добавь негативные сценарии без ослабления существующих тестов.',
  },
  general: {
    name: 'Универсальный разработчик', icon: 'pi-code', paths: '*',
    specialty: 'Изменения в нескольких модулях',
    instructions: 'Соотнеси изменения с критериями задачи. Сохрани совместимость между модулями.',
  },
  planner: {
    name: 'Планировщик', icon: 'pi-sitemap', paths: '',
    specialty: 'Декомпозиция задач и зависимости',
    instructions: 'Разделяй работу по зонам ответственности исполнителей. Укажи зависимости между шагами.',
  },
  reviewer: {
    name: 'Ревьюер', icon: 'pi-shield', paths: '',
    specialty: 'Независимая проверка результата',
    instructions: 'Проверь критерии приёмки, безопасность и регрессии. Для замечаний укажи место и последствия.',
  },
};

export const roles = Object.keys(templates) as Role[];
export const readOnly = (role: Role) => role === 'planner' || role === 'reviewer';
export const toDraft = ({ writePaths, budget, ...fields }: AgentProfileDto): ProfileDraft =>
  ({ ...fields, paths: writePaths.join('\n'), budget: budget?.toString() ?? '' });

export function toProfile(draft: ProfileDraft): AgentProfileDto {
  const { paths, budget, model, ...fields } = draft;
  return {
    ...fields,
    name: fields.name.trim(), specialty: fields.specialty.trim(),
    writePaths: readOnly(fields.role) ? [] : paths.split('\n').map(s => s.trim()).filter(Boolean),
    ...(model ? { model } : {}),
    ...(budget ? { budget: Number(budget) } : {}),
  };
}

function validPath(path: string): boolean {
  const relative = path.replace(/\/$/, '');
  if (relative.length > 512 || /[\\:*?\[\]{}\x00-\x1f\x7f]/.test(relative)) return false;
  return relative.split('/').every(part =>
    !!part && part === part.trim() && !part.endsWith('.') && !/^(?:\.git|\.env(?:\..*)?|auth\.json)$/i.test(part));
}

export function profileIssue(draft: ProfileDraft, team: ProfileDraft[]): string {
  const p = toProfile(draft);
  if (!p.name || p.name.length > 80) return 'Укажите имя до 80 символов.';
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(p.id)) return 'ID начинается с латинской буквы. Допускаются строчные буквы, цифры и дефис, до 32 символов.';
  if (team.some(other => other !== draft && other.id === p.id)) return 'ID должен быть уникальным в проекте.';
  if (!p.specialty || p.specialty.length > 160) return 'Укажите специализацию до 160 символов.';
  if (p.instructions.length > 3000) return 'Сократите инструкции до 3000 символов.';
  if (p.model && !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/.test(p.model)) return 'Проверьте название модели. Пробелы недопустимы.';
  if (draft.budget && (!/^\d+$/.test(draft.budget) || !p.budget || p.budget > 1e9))
    return 'Бюджет должен быть целым числом от 1 до 1 000 000 000.';
  if (readOnly(p.role)) {
    if (p.enabled && team.some(other => other !== draft && other.role === p.role && other.enabled))
      return 'Для этой роли можно включить только один профиль.';
  } else {
    if (p.writePaths.length < 1 || p.writePaths.length > 16) return 'Укажите от 1 до 16 путей для изменений.';
    if (p.writePaths.includes('*')) return p.writePaths.length === 1 ? '' : 'Символ * укажите отдельно от других путей.';
    if (new Set(p.writePaths).size !== p.writePaths.length) return 'Уберите повторяющиеся пути.';
    if (!p.writePaths.every(validPath)) return 'Введите относительные пути без подстановок, переходов вверх и секретных файлов.';
  }
  return '';
}
