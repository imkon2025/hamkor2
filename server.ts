import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import {
  buildPlatformSnapshot,
  executeSuperAdminAction,
  recordCenterBillingUpdate,
  runSuperAdminAiChat,
  toApiErrorResponse,
  verifySuperAdminFromAuthHeader,
} from './server/superAiEngine.ts';
import type { ChatTurnInput, ExecuteActionRequest, SubscriptionPlan } from './server/superAiEngine.ts';

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

function getErrorStatus(err: unknown): number {
  if (typeof err === 'object' && err !== null && 'httpStatus' in err) {
    const code = Number((err as { httpStatus: unknown }).httpStatus);
    if (Number.isInteger(code) && code >= 400 && code < 600) {
      return code;
    }
  }
  if (typeof err === 'object' && err !== null && 'status' in err) {
    const code = Number((err as { status: unknown }).status);
    if (Number.isInteger(code) && code >= 400 && code < 600) {
      return code;
    }
  }
  return 500;
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return 'Internal server error';
}

async function startServer(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  // Health check
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    });
  });

  // Super Admin AI Platform Snapshot & Health
  app.get('/api/super-ai/overview', async (req: Request, res: Response) => {
    try {
      const admin = await verifySuperAdminFromAuthHeader(req.headers.authorization);
      const snapshot = await buildPlatformSnapshot(admin.idToken);
      res.json({ snapshot });
    } catch (err) {
      const failure = toApiErrorResponse(err, req.path);
      res.status(failure.status).json({ error: failure.error });
    }
  });

  // Super Admin AI Executive Chat (Server-side Gemini + Verified Role)
  app.post('/api/super-ai/chat', async (req: Request, res: Response) => {
    try {
      const admin = await verifySuperAdminFromAuthHeader(req.headers.authorization);
      const body = req.body as {
        message?: unknown;
        language?: unknown;
        history?: unknown;
      };

      const message = typeof body?.message === 'string' ? body.message.trim() : '';
      if (!message || message.length > 4000) {
        res.status(400).json({ error: 'Message is required (1-4000 characters).' });
        return;
      }

      const rawLang = body?.language;
      const language: 'tj' | 'ru' | 'en' =
        rawLang === 'ru' || rawLang === 'en' ? rawLang : 'tj';

      const history: ChatTurnInput[] = Array.isArray(body?.history)
        ? body.history
            .filter(
              (item): item is { role: 'user' | 'assistant'; content: string } =>
                typeof item === 'object' &&
                item !== null &&
                (item.role === 'user' || item.role === 'assistant') &&
                typeof item.content === 'string' &&
                item.content.trim().length > 0
            )
            .slice(-12)
            .map((item) => ({
              role: item.role,
              content: item.content.slice(0, 4000),
            }))
        : [];

      const snapshot = await buildPlatformSnapshot(admin.idToken);
      const response = await runSuperAdminAiChat({
        snapshot,
        message,
        language,
        history,
      });

      res.json({
        response,
        snapshotGeneratedAt: snapshot.generatedAt,
      });
    } catch (err) {
      const failure = toApiErrorResponse(err, req.path);
      res.status(failure.status).json({ error: failure.error });
    }
  });

  // Confirmed AI Administrative Action Execution (Predefined Allowlisted Writes Only)
  app.post('/api/super-ai/execute-action', async (req: Request, res: Response) => {
    try {
      const admin = await verifySuperAdminFromAuthHeader(req.headers.authorization);
      const body = req.body as ExecuteActionRequest;
      if (!body || typeof body !== 'object') {
        res.status(400).json({ error: 'Invalid request payload.' });
        return;
      }

      const result = await executeSuperAdminAction(admin, body);
      res.json(result);
    } catch (err) {
      const failure = toApiErrorResponse(err, req.path);
      res.status(failure.status).json({ error: failure.error });
    }
  });

  // Direct Subscription / Payment Recording from Super AI Finance Panel
  app.post('/api/super-ai/billing/record', async (req: Request, res: Response) => {
    try {
      const admin = await verifySuperAdminFromAuthHeader(req.headers.authorization);
      const body = req.body as {
        centerId?: string;
        plan?: SubscriptionPlan;
        amount?: number;
        status?: 'paid' | 'pending' | 'overdue';
        kind?: 'payment' | 'invoice' | 'renewal' | 'upgrade';
        extendMonths?: number;
        note?: string;
      };

      const validStatus =
        body?.status === 'pending' || body?.status === 'overdue' ? body.status : 'paid';
      const validKind =
        body?.kind === 'invoice' || body?.kind === 'renewal' || body?.kind === 'upgrade'
          ? body.kind
          : 'payment';

      const result = await recordCenterBillingUpdate(admin, {
        centerId: String(body?.centerId || ''),
        plan: (body?.plan || 'basic') as SubscriptionPlan,
        amount: Number(body?.amount ?? 0),
        status: validStatus,
        kind: validKind,
        extendMonths: Number(body?.extendMonths ?? 1),
        note: typeof body?.note === 'string' ? body.note : '',
      });

      res.json(result);
    } catch (err) {
      const failure = toApiErrorResponse(err, req.path);
      res.status(failure.status).json({ error: failure.error });
    }
  });

  // Ensure unknown /api/* routes return JSON 404 rather than HTML
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response, next: NextFunction) => {
      const indexPath = path.join(distDir, 'index.html');
      if (!fs.existsSync(indexPath)) {
        next();
        return;
      }
      res.sendFile(indexPath);
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`HAMKOR server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start HAMKOR server:', err);
  process.exit(1);
});
