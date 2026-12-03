import {
  buildPlatformSnapshot,
  executeSuperAdminAction,
  recordCenterBillingUpdate,
  runSuperAdminAiChat,
  toApiErrorResponse,
  verifySuperAdminFromAuthHeader,
} from './superAiEngine.ts';
import type { ChatTurnInput, ExecuteActionRequest, SubscriptionPlan } from './superAiEngine.ts';

/**
 * Vercel Serverless entry for HAMKOR SUPER AI.
 * Source of truth for the bundled file api/super-ai/[...route].js
 * (rebuild with: npm run build:api).
 *
 * Routes (same contract as server.ts):
 *   GET  /api/super-ai/overview
 *   POST /api/super-ai/chat
 *   POST /api/super-ai/execute-action
 *   POST /api/super-ai/billing/record
 */

interface VercelLikeRequest {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  query?: Record<string, string | string[] | undefined>;
  body?: unknown;
}

interface VercelLikeResponse {
  setHeader(name: string, value: string): void;
  status(code: number): VercelLikeResponse;
  json(payload: unknown): void;
}

function parseBody(body: unknown): Record<string, unknown> {
  if (typeof body === 'string') {
    try {
      const parsed = JSON.parse(body);
      return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
}

export default async function handler(req: VercelLikeRequest, res: VercelLikeResponse): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');

  const routeParam = req.query?.route;
  const route = (Array.isArray(routeParam) ? routeParam.join('/') : routeParam || '').replace(/^\/+|\/+$/g, '');
  const method = (req.method || 'GET').toUpperCase();
  const authorization = Array.isArray(req.headers.authorization)
    ? req.headers.authorization[0]
    : req.headers.authorization;

  try {
    if (route === 'overview' && method === 'GET') {
      const admin = await verifySuperAdminFromAuthHeader(authorization);
      const snapshot = await buildPlatformSnapshot(admin.idToken);
      res.status(200).json({ snapshot });
      return;
    }

    if (route === 'chat' && method === 'POST') {
      const admin = await verifySuperAdminFromAuthHeader(authorization);
      const body = parseBody(req.body);
      const message = typeof body.message === 'string' ? body.message.trim() : '';
      if (!message || message.length > 4000) {
        res.status(400).json({ error: 'Message is required (1-4000 characters).' });
        return;
      }
      const language: 'tj' | 'ru' | 'en' = body.language === 'ru' || body.language === 'en' ? body.language : 'tj';
      const history: ChatTurnInput[] = Array.isArray(body.history)
        ? (body.history as unknown[])
            .filter(
              (item): item is { role: 'user' | 'assistant'; content: string } =>
                typeof item === 'object' &&
                item !== null &&
                ((item as { role?: unknown }).role === 'user' || (item as { role?: unknown }).role === 'assistant') &&
                typeof (item as { content?: unknown }).content === 'string' &&
                (item as { content: string }).content.trim().length > 0
            )
            .slice(-12)
            .map((item) => ({ role: item.role, content: item.content.slice(0, 4000) }))
        : [];

      const snapshot = await buildPlatformSnapshot(admin.idToken);
      const response = await runSuperAdminAiChat({ snapshot, message, language, history });
      res.status(200).json({ response, snapshotGeneratedAt: snapshot.generatedAt });
      return;
    }

    if (route === 'execute-action' && method === 'POST') {
      const admin = await verifySuperAdminFromAuthHeader(authorization);
      const body = parseBody(req.body);
      if (Object.keys(body).length === 0) {
        res.status(400).json({ error: 'Invalid request payload.' });
        return;
      }
      const result = await executeSuperAdminAction(admin, body as unknown as ExecuteActionRequest);
      res.status(200).json(result);
      return;
    }

    if (route === 'billing/record' && method === 'POST') {
      const admin = await verifySuperAdminFromAuthHeader(authorization);
      const body = parseBody(req.body) as {
        centerId?: string;
        plan?: SubscriptionPlan;
        amount?: number;
        status?: 'paid' | 'pending' | 'overdue';
        kind?: 'payment' | 'invoice' | 'renewal' | 'upgrade';
        extendMonths?: number;
        note?: string;
      };
      const validStatus = body.status === 'pending' || body.status === 'overdue' ? body.status : 'paid';
      const validKind =
        body.kind === 'invoice' || body.kind === 'renewal' || body.kind === 'upgrade' ? body.kind : 'payment';
      const result = await recordCenterBillingUpdate(admin, {
        centerId: String(body.centerId || ''),
        plan: (body.plan || 'basic') as SubscriptionPlan,
        amount: Number(body.amount ?? 0),
        status: validStatus,
        kind: validKind,
        extendMonths: Number(body.extendMonths ?? 1),
        note: typeof body.note === 'string' ? body.note : '',
      });
      res.status(200).json(result);
      return;
    }

    res.status(404).json({ error: 'API endpoint not found.' });
  } catch (err) {
    const failure = toApiErrorResponse(err, `/api/super-ai/${route}`);
    res.status(failure.status).json({ error: failure.error });
  }
}
