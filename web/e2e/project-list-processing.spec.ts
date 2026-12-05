import { expect, test } from '@playwright/test';

const id = (suffix: number) => '10000000-1000-4000-8000-' + String(suffix).padStart(12, '0');
const project = { id: id(1), name: 'Основной проект', version: 1, scopes: [], intakeMode: true,
  role: 'engineer', actions: ['project:read', 'project:engineer'], receiptState: 'inventory_sealed', receiptNumber: 9 };
const empty = { id: id(2), name: 'Пустой проект', receiptState: 'awaiting_receipt' };
const legacy = { id: id(3), name: 'Старый проект', receiptState: 'inventory_sealed', receiptNumber: 4 };
const restricted = { id: id(4), name: 'Только фрагмент', scopeId: id(5), receiptState: 'inventory_open', receiptNumber: 81 };
const blocked = { receiptId: id(6), number: 7 };
const newer = { receiptId: id(7), number: 9 };
const older = { receiptId: id(8), number: 4 };
const receiptPage = '/projects/' + project.id + '/receipts/' + newer.receiptId;

test('список проектов обновляет выбранное поступление и открывает его опись', async ({ page }) => {
  const batches: string[][] = [];
  let status: 'blocked' | 'unavailable' | 'recovered' = 'blocked';
  await page.route('**/api/**', async route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/api/me') {
      return route.fulfill({ json: {
        csrfToken: 'synthetic', user: { id: id(10), login: 'engineer' },
        projects: [project, empty, legacy, restricted],
      } });
    }
    if (pathname === '/api/me/project-processing') {
      batches.push((searchParams.get('projectIds') ?? '').split(','));
      if (status === 'unavailable') return route.fulfill({ status: 503, json: { code: 'unavailable' } });
      const attention = status === 'blocked'
        ? { ...blocked, steps: [{ stage: 'archive', state: 'failed', reason: 'archive_encrypted', done: 0, total: 1, running: 0, changedAt: null }] }
        : { ...newer, steps: [{ stage: 'reading', state: 'running', reason: null, done: 1, total: 2, running: 1, changedAt: null }] };
      return route.fulfill({ json: { projects: { [project.id]: attention, [empty.id]: null, [legacy.id]: { ...older, steps: [] } } } });
    }
    if (pathname === '/api/projects/' + project.id) return route.fulfill({ json: project });
    if (pathname === '/api/projects/' + project.id + '/receipts') {
      return route.fulfill({ json: { receipts: [], nextCursor: null } });
    }
    if (pathname === '/api/receipts/' + newer.receiptId + '/inventory') {
      return route.fulfill({ json: { ...newer, projectId: project.id, sealed: true, inventoryOpen: false,
        manifest: null, occurrences: [], uploads: [], imports: [],
      } });
    }
    return route.fulfill({ status: 404, json: { code: 'not_found' } });
  });

  await page.goto('/projects');
  const row = (name: string) => page.getByRole('listitem').filter({ has: page.getByRole('link', { name, exact: true }) });
  const main = row(project.name);
  await expect(main).toContainText('Не удалось полностью распаковать архив');
  await expect(main).toContainText('Архив защищён паролем');
  await expect(main.getByRole('link', { name: 'Поступление №7' })).toHaveAttribute('href',
    '/projects/' + project.id + '/receipts/' + blocked.receiptId);
  await expect(row(empty.name)).toContainText('Ожидается первый комплект');
  await expect(row(legacy.name)).toContainText('Состояние обработки пока не подтверждено');
  await expect(row(legacy.name)).toContainText('Опись закрыта');
  await expect(row(restricted.name)).toContainText('Опубликованный фрагмент');
  await expect(row(restricted.name)).not.toContainText('Поступление №81');
  expect(batches).toEqual([[project.id, empty.id, legacy.id]]);

  status = 'unavailable';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(main).toContainText('Статус не обновлён');
  status = 'recovered';
  await page.getByRole('button', { name: 'Обновить', exact: true }).click();
  await expect(main).toContainText('Идёт распознавание');
  await expect(main).not.toContainText('Статус не обновлён');

  const inventory = page.waitForResponse(response => new URL(response.url()).pathname === '/api/receipts/' + newer.receiptId + '/inventory');
  await main.getByRole('link', { name: 'Поступление №9' }).click();
  await expect(page).toHaveURL(new RegExp(receiptPage + '$'));
  expect((await inventory).status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'Поступление №9' })).toBeVisible();
});
