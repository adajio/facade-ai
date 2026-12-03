import type { FastifyInstance, FastifyRequest } from 'fastify';
import { readSession } from './auth.js';
import { AccessError } from './errors.js';

type Failure = { code: string; route: string; status: number };
const identifier = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const uploadPartBytesRead = new WeakMap<FastifyRequest, number>();

function params(request: FastifyRequest) {
  const values = (request.params ?? {}) as Record<string, unknown>;
  return ['projectId', 'receiptId', 'uploadId', 'versionId'].map((key) => {
    const value = values[key];
    return typeof value === 'string' && identifier.test(value) ? value : null;
  });
}

function responseCode(payload: unknown) {
  if (typeof payload !== 'string' || payload.length > 4096) return undefined;
  try {
    const code = JSON.parse(payload)?.code;
    return typeof code === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

export function recordApiFailures(app: FastifyInstance) {
  const failures = new WeakMap<FastifyRequest, Failure>();
  const recorded = new WeakSet<FastifyRequest>();
  const sqlStates = new WeakMap<FastifyRequest, string>();
  app.addHook('onError', async (request, _reply, error) => {
    if (typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)) sqlStates.set(request, error.code);
  });
  app.addHook('onSend', async (request, reply, payload) => {
    const route = request.routeOptions.url;
    const status = reply.statusCode;
    if (!route?.startsWith('/api/') || route === '/api/admin/activity-journal' ||
        (status < 500 && (status < 400 || ['GET', 'HEAD', 'OPTIONS'].includes(request.method)))) return payload;
    failures.set(request, {
      code: sqlStates.get(request) ?? responseCode(payload) ?? `http_${status}`, route, status,
    });
    return payload;
  });
  async function persist(request: FastifyRequest, { code, route, status }: Failure) {
    if (recorded.has(request)) return;
    recorded.add(request);
    try {
      const actor = await readSession(app.db, request);
      const rawPart = (request.params as { number?: string } | undefined)?.number;
      const part = rawPart && /^\d{1,9}$/.test(rawPart) ? Number(rawPart) : null;
      const rawAttempt = request.headers['x-upload-attempt'];
      const attempt = part && typeof rawAttempt === 'string' && identifier.test(rawAttempt) ? rawAttempt : null;
      const rawLength = request.headers['content-length'];
      const expectedBytes = part && typeof rawLength === 'string' && /^\d{1,9}$/.test(rawLength) ? Number(rawLength) : null;
      await app.db.query(`WITH resource AS (
        SELECT p.id AS project_id, r.id AS receipt_id, u.id AS upload_id
        FROM (SELECT COALESCE($4::uuid,
          (SELECT project_id FROM intake_receipts WHERE id=$5),
          (SELECT project_id FROM intake_uploads WHERE id=$6),
          (SELECT project_id FROM intake_reader_jobs WHERE version_id=$7)) AS id) supplied
        JOIN projects p ON p.id=supplied.id AND p.organization_id=$1
        LEFT JOIN intake_uploads u ON u.project_id=p.id AND u.id=$6
        LEFT JOIN intake_receipts r ON r.project_id=p.id AND r.id=COALESCE($5::uuid,
          (SELECT receipt_id FROM intake_uploads WHERE id=$6),
          (SELECT receipt_id FROM intake_reader_jobs WHERE version_id=$7))
      )
      INSERT INTO access_audit(organization_id,actor_id,project_id,role,action,outcome,request_id,object_id,details)
      VALUES($1,$2,(SELECT project_id FROM resource),'user',$3,$8,$9,(SELECT upload_id FROM resource),
        jsonb_strip_nulls(jsonb_build_object('receiptId',(SELECT receipt_id FROM resource),
          'httpStatus',$10::int,'part',$11::int,'uploadAttempt',$12::uuid,'expectedBytes',$13::int,'readBytes',$14::int)))`,
      [actor.organizationId, actor.id, `http.${request.method} ${route}`, ...params(request), code, request.id, status, part, attempt, expectedBytes, uploadPartBytesRead.get(request) ?? null]);
    } catch (error) {
      if (!(error instanceof AccessError)) {
        request.log.warn({ code, route, status }, 'Activity journal could not persist request failure');
      }
    }
  }
  app.addHook('onResponse', async (request) => {
    const failure = failures.get(request);
    if (failure) await persist(request, failure);
  });
  app.addHook('onRequestAbort', async (request) => {
    const route = request.routeOptions.url;
    if (route === '/api/uploads/:uploadId/parts/:number') {
      await persist(request, { code: 'upload_connection_interrupted', route, status: 499 });
    }
  });
}
