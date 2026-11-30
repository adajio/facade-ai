import { expect, test } from '@playwright/test';

test('Администратор открывает журнал и уточняет причину по поступлению', async ({ page }) => {
  const example = {
    source: 'reading', id: '1', at: '2026-11-30T15:00:00.000000Z', actor: null,
    projectId: 'fixture-project', projectName: 'Тестовый фасад', receiptId: 'fixture-receipt', receiptNumber: '3',
    action: 'a1_ocr', status: 'unknown', reason: 'provider_timeout_outcome_unknown', issue: true,
    requestId: 'fixture-request', objectId: null, httpStatus: null, history: null, part: null, size: null,
  };
  const requests: URLSearchParams[] = [];
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/me') return route.fulfill({
      json: { user: { id: 'fixture', login: 'administrator' }, projects: [], csrfToken: 'fixture', actions: ['organization:admin'] },
    });
    if (url.pathname === '/api/users') return route.fulfill({ json: { users: [] } });
    if (url.pathname === '/api/admin/activity-journal') {
      requests.push(url.searchParams);
      return route.fulfill({ json: {
        events: [example], from: '2026-11-29T18:00:00.000Z', to: '2026-11-30T18:00:00.000Z',
      } });
    }
    return route.fulfill({ status: 404, json: { code: 'not_found' } });
  });

  await page.goto('/admin');
  await page.getByRole('link', { name: 'Журнал системы' }).click();
  await expect(page.getByRole('heading', { name: 'Журнал системы' })).toBeVisible();
  await expect(page.getByRole('cell', { name: /OCR · Сценарий A1/ })).toBeVisible();
  await expect(page.getByText('Поставщик не подтвердил результат до истечения тайм-аута.')).toBeVisible();
  await page.getByText('Подробности', { exact: true }).click();
  await expect(page.getByText('Запрос · fixture-request')).toBeVisible();
  await page.getByLabel('Только ошибки и ограничения').check();
  await page.getByRole('button', { name: 'Поступление №3' }).click();
  await expect.poll(() => requests.at(-1)?.get('receiptId')).toBe('fixture-receipt');
  expect(requests.at(-1)?.get('issues')).toBe('1');
  expect(requests.at(-1)?.get('projectId')).toBe('fixture-project');
});
