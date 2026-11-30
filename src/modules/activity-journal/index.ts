import type { FastifyInstance } from 'fastify';
import { requireAccess } from '../access/index.js';
import { uuid } from '../access/auth.js';
import { invalid } from '../access/errors.js';
import { parseCursor, readEvents } from './events.js';

const hour = 3_600_000;

export async function register(app: FastifyInstance) {
  app.get<{ Querystring: Record<string, string | undefined> }>('/api/admin/activity-journal', async (request) => {
    const actor = await requireAccess(app.db, request, { action: 'organization:admin' });
    const { projectId, receiptId, hours = '24', issues, to, cursor } = request.query;
    const end = to ?? new Date().toISOString();
    const timestamp = Date.parse(end);
    if (!['24', '72', '168'].includes(hours) || (issues !== undefined && issues !== '1') ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(end) || !Number.isFinite(timestamp) ||
        timestamp > Date.now() || new Date(timestamp).toISOString() !== end) {
      throw invalid('invalid_journal_filter', 'Укажите допустимый период журнала.');
    }
    let before;
    try { before = parseCursor(cursor); }
    catch { throw invalid('invalid_journal_cursor', 'Откройте журнал заново.'); }
    const from = new Date(timestamp - Number(hours) * hour).toISOString();
    const page = await readEvents(app.db, {
      organizationId: actor.organizationId, from, to: end,
      projectId: projectId === undefined ? undefined : uuid(projectId),
      receiptId: receiptId === undefined ? undefined : uuid(receiptId),
      issues: issues === '1',
    }, 60, before);
    return { ...page, from, to: end };
  });
}
