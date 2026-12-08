import type { VercelRequest, VercelResponse } from '@vercel/node';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { createHash, timingSafeEqual } from 'crypto';
import { dedupeLabels } from '../src/shared/labels.js';
import { DEFAULT_AI_RULE } from '../src/shared/ai.js';

// Stable document ID for the single-admin key slot (not tied to a person's name).
const MCP_KEY_DOC = 'singleton';

const RUN = 'current';
const VALID_PRI = ['Critical', 'High', 'Medium', 'Low'];

// Guard singleton initialization
function ensureAdminApp() {
  if (getApps().length > 0) return;
  const sa = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!sa) throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON not set');
  initializeApp({ credential: cert(JSON.parse(sa)) });
}

function sha256hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

async function validateToken(token: string): Promise<boolean> {
  ensureAdminApp();
  const db = getFirestore();
  const snap = await db.collection('mcpKeys').doc(MCP_KEY_DOC).get();
  if (!snap.exists) return false;
  const stored = snap.data()?.keyHash as string | undefined;
  if (!stored) return false;
  const incoming = sha256hex(token);
  try {
    return timingSafeEqual(Buffer.from(incoming, 'hex'), Buffer.from(stored, 'hex'));
  } catch {
    return false;
  }
}

const TOOLS = [
  { name: 'qa_list_tests', description: 'List all test IDs and statuses', inputSchema: { type: 'object', properties: { filter: { type: 'string', enum: ['Failed','Blocked','Not tested','Passed'], description: 'Optional status filter' } }, required: [] } },
  { name: 'qa_get_test', description: 'Get full details of one test', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'qa_update_test', description: "Update a test's status and/or notes", inputSchema: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string' }, notes: { type: 'string' } }, required: ['id','status'] } },
  { name: 'qa_list_bugs', description: 'List all logged bugs', inputSchema: { type: 'object', properties: {}, required: [] } },
  { name: 'qa_add_bug', description: 'Add a new bug report', inputSchema: { type: 'object', properties: { title: { type: 'string' }, sev: { type: 'string' }, area: { type: 'string' }, steps: { type: 'string' } }, required: ['title','sev'] } },
  { name: 'qa_add_checklist', description: 'Add a new checklist (one thing to test, with steps and a guide).', inputSchema: { type: 'object', properties: { title: { type: 'string' }, priority: { type: 'string', enum: ['Critical','High','Medium','Low'] }, labels: { type: 'array', items: { type: 'string' } }, steps: { type: 'array', items: { type: 'string' } }, notes: { type: 'string' } }, required: ['title','steps'] } },
  { name: 'qa_list_checklists', description: 'List all checklists', inputSchema: { type: 'object', properties: { status: { type: 'string', enum: ['Not started','In progress','Done'] }, label: { type: 'string' } }, required: [] } },
  { name: 'qa_update_checklist', description: "Update one checklist's title, priority, labels, steps or notes", inputSchema: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, priority: { type: 'string', enum: ['Critical','High','Medium','Low'] }, labels: { type: 'array', items: { type: 'string' } }, steps: { type: 'array', items: { type: 'string' } }, notes: { type: 'string' } }, required: ['id'] } },
  { name: 'qa_summary', description: 'Return pass/fail/blocked/not-tested counts', inputSchema: { type: 'object', properties: {}, required: [] } },
];

async function getAiRuleText(): Promise<string> {
  ensureAdminApp();
  const db = getFirestore();
  const snap = await db.collection('qaRuns').doc(RUN).collection('meta').doc('aiRules').get();
  const text = snap.exists ? (snap.data()?.text as string | undefined) : '';
  return text && text.trim() ? text.trim() : DEFAULT_AI_RULE;
}

/** Flag clear developer terms (whole words) so the AI can rewrite instead of failing. */
function codeTerms(text: string): string[] {
  const t = text.toLowerCase();
  const words = ['api', 'endpoint', 'sql', 'json', 'http', 'console', 'commit'];
  const hits: string[] = [];
  for (const w of words) {
    if (new RegExp(`\\b${w}\\b`).test(t)) hits.push(w);
  }
  if (t.includes('stack trace')) hits.push('stack trace');
  return hits;
}

function sid(): string {
  return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function todayIso(): string {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

function checklistStatus(data: any): string {
  const map = data && typeof data.steps === 'object' && !Array.isArray(data.steps) ? data.steps : {};
  const steps: any[] = Object.values(map);
  const done = steps.filter((s: any) => s && s.d).length;
  return !steps.length ? 'Not started' : done === 0 ? 'Not started' : done === steps.length ? 'Done' : 'In progress';
}

function stepsFromArgs(args: Record<string, any>): string[] {
  const raw = Array.isArray(args.steps)
    ? args.steps
    : typeof args.steps === 'string'
      ? String(args.steps).split(/\r?\n/)
      : [];
  return raw.map((s: any) => String(s ?? '').trim()).filter(Boolean);
}

function stepsToFirestore(texts: string[]): { stepOrder: string[]; steps: Record<string, any> } {
  const stepOrder: string[] = [];
  const steps: Record<string, any> = {};
  for (const t of texts) {
    const id = sid();
    stepOrder.push(id);
    steps[id] = { t, d: false };
  }
  return { stepOrder, steps };
}

async function handleToolCall(name: string, args: Record<string, any>): Promise<string> {
  ensureAdminApp();
  const db = getFirestore();

  if (name === 'qa_list_tests') {
    const snap = await db.collection('qaRuns').doc(RUN).collection('tests').get();
    let tests = snap.docs.map(d => ({ id: d.data().testId || d.id, status: d.data().status || 'Not tested' }));
    if (args.filter) tests = tests.filter(t => t.status === args.filter);
    return JSON.stringify(tests, null, 2);
  }
  if (name === 'qa_get_test') {
    const id = String(args.id).replace(/\//g, '__').slice(0, 1400);
    const snap = await db.collection('qaRuns').doc(RUN).collection('tests').doc(id).get();
    if (!snap.exists) return JSON.stringify({ error: 'Test not found' });
    return JSON.stringify(snap.data(), null, 2);
  }
  if (name === 'qa_update_test') {
    const id = String(args.id).replace(/\//g, '__').slice(0, 1400);
    const VALID_STATUSES = ['Passed', 'Failed', 'Blocked', 'Not tested', 'Not applicable'];
    const status = String(args.status ?? '').slice(0, 64);
    if (!VALID_STATUSES.includes(status)) {
      throw new Error(`Invalid status: ${status}. Must be one of: ${VALID_STATUSES.join(', ')}`);
    }
    const notes = String(args.notes ?? '').slice(0, 4096);
    const ref = db.collection('qaRuns').doc(RUN).collection('tests').doc(id);
    await ref.set({ testId: id, status, notes, updatedAt: new Date().toISOString() }, { merge: true });
    return JSON.stringify({ ok: true, id, status });
  }
  if (name === 'qa_list_bugs') {
    const snap = await db.collection('qaRuns').doc(RUN).collection('bugs').get();
    return JSON.stringify(snap.docs.map(d => ({ ...d.data(), id: d.data().bugId || d.id })), null, 2);
  }
  if (name === 'qa_add_bug') {
    const VALID_SEVS = ['Critical', 'High', 'Medium', 'Low'];
    const title = String(args.title ?? '').slice(0, 256);
    const sev = String(args.sev ?? '').slice(0, 64);
    if (!VALID_SEVS.includes(sev)) {
      throw new Error(`Invalid sev: ${sev}. Must be one of: ${VALID_SEVS.join(', ')}`);
    }
    const area = String(args.area ?? '').slice(0, 256);
    const steps = String(args.steps ?? '').slice(0, 4096);
    const id = `bug-${Date.now()}`;
    await db.collection('qaRuns').doc(RUN).collection('bugs').doc(id).set({
      bugId: id, title, sev, area, steps, createdAt: new Date().toISOString()
    });
    return JSON.stringify({ ok: true, id });
  }
  if (name === 'qa_add_checklist') {
    const title = String(args.title ?? '').slice(0, 256);
    const pri = String(args.priority ?? args.pri ?? 'Medium');
    if (!VALID_PRI.includes(pri)) {
      throw new Error(`Invalid priority: ${pri}. Must be one of: ${VALID_PRI.join(', ')}`);
    }
    const labels = dedupeLabels(
      Array.isArray(args.labels)
        ? args.labels
        : typeof args.labels === 'string'
          ? [args.labels]
          : []
    ).slice(0, 10);
    const stepTexts = stepsFromArgs(args);
    if (!stepTexts.length) throw new Error('A checklist needs at least one step.');
    if (stepTexts.length > 30) throw new Error('Too many steps (max 30).');
    if (stepTexts.some((s) => s.length > 280)) {
      throw new Error('Each step must be 280 characters or fewer.');
    }
    const notes = String(args.notes ?? '').slice(0, 4096);
    const rule = await getAiRuleText();
    const terms = codeTerms([title, ...stepTexts, notes].join('\n'));
    if (terms.length) {
      return JSON.stringify({
        ok: false,
        retry: true,
        message: `Please rewrite this checklist in plain, non-technical language. Remove these developer terms: ${terms.join(', ')}.`,
        aiRules: rule,
      });
    }
    const { stepOrder, steps } = stepsToFirestore(stepTexts);
    const id = `check-${Date.now()}`;
    await db.collection('qaRuns').doc(RUN).collection('checklists').doc(id).set({
      checkId: id,
      seq: null,
      title,
      pri,
      labels,
      notes,
      shots: [],
      stepOrder,
      steps,
      date: todayIso(),
      deleted: false,
      createdAt: new Date().toISOString(),
      updatedBy: 'mcp',
      updatedAt: new Date().toISOString(),
    });
    return JSON.stringify({ ok: true, id, aiRules: rule });
  }
  if (name === 'qa_list_checklists') {
    const snap = await db.collection('qaRuns').doc(RUN).collection('checklists').get();
    let items: any[] = snap.docs.map((d) => ({ ...d.data(), id: d.data().checkId || d.id }));
    if (args.status) {
      items = items.filter((c) => checklistStatus(c) === args.status);
    }
    if (args.label) {
      const key = String(args.label).trim().toLowerCase();
      items = items.filter((c) =>
        (Array.isArray(c.labels) ? c.labels : []).some(
          (l: string) => String(l).trim().toLowerCase() === key
        )
      );
    }
    return JSON.stringify(items, null, 2);
  }
  if (name === 'qa_update_checklist') {
    const id = String(args.id).replace(/\//g, '__').slice(0, 1400);
    const ref = db.collection('qaRuns').doc(RUN).collection('checklists').doc(id);
    const snap = await ref.get();
    if (!snap.exists) return JSON.stringify({ error: 'Checklist not found' });
    const existing = snap.data() as Record<string, any>;
    const patch: Record<string, any> = {};
    if (args.title !== undefined) patch.title = String(args.title).slice(0, 256);
    if (args.priority !== undefined || args.pri !== undefined) {
      const pri = String(args.priority ?? args.pri ?? 'Medium');
      if (!VALID_PRI.includes(pri)) {
        throw new Error(`Invalid priority: ${pri}. Must be one of: ${VALID_PRI.join(', ')}`);
      }
      patch.pri = pri;
    }
    if (args.labels !== undefined) {
      patch.labels = dedupeLabels(
        Array.isArray(args.labels) ? args.labels : [args.labels]
      ).slice(0, 10);
    }
    if (args.notes !== undefined) patch.notes = String(args.notes).slice(0, 4096);
    const rule = await getAiRuleText();
    if (args.steps !== undefined) {
      const stepTexts = stepsFromArgs(args);
      if (!stepTexts.length) throw new Error('A checklist needs at least one step.');
      if (stepTexts.length > 30) throw new Error('Too many steps (max 30).');
      if (stepTexts.some((s) => s.length > 280)) {
        throw new Error('Each step must be 280 characters or fewer.');
      }
      const terms = codeTerms(
        [patch.title || existing.title || '', ...stepTexts, patch.notes || existing.notes || ''].join('\n')
      );
      if (terms.length) {
        return JSON.stringify({
          ok: false,
          retry: true,
          message: `Please rewrite this checklist in plain, non-technical language. Remove these developer terms: ${terms.join(', ')}.`,
          aiRules: rule,
        });
      }
      const { stepOrder, steps } = stepsToFirestore(stepTexts);
      patch.stepOrder = stepOrder;
      patch.steps = steps;
    }
    if (Object.keys(patch).length === 0) return JSON.stringify({ ok: true, id, aiRules: rule });
    patch.updatedBy = 'mcp';
    patch.updatedAt = new Date().toISOString();
    await ref.set(patch, { merge: true });
    return JSON.stringify({ ok: true, id, aiRules: rule });
  }
  if (name === 'qa_summary') {
    const snap = await db.collection('qaRuns').doc(RUN).collection('tests').get();
    const counts: Record<string, number> = { Passed: 0, Failed: 0, Blocked: 0, 'Not tested': 0, Other: 0 };
    snap.docs.forEach(d => {
      const s: string = d.data().status || 'Not tested';
      if (s in counts) counts[s]++; else counts.Other++;
    });
    return JSON.stringify(counts, null, 2);
  }
  throw new Error(`Unknown tool: ${name}`);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // CORS — allow same-origin test pings and future cross-origin browser clients
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  // Extract token from ?key= or Authorization: Bearer
  const token = (req.query.key as string | undefined) ||
    (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined);

  if (!token) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  let authed = false;
  try {
    authed = await validateToken(token);
  } catch (err: any) {
    return res.status(500).json({ error: 'Auth check failed: ' + String(err?.message || err) });
  }
  if (!authed) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const body = req.body as any;
  const { jsonrpc, id, method, params } = body || {};
  const rpcId = id ?? null;

  if (method === 'initialize') {
    return res.status(200).json({
      jsonrpc: '2.0', id: rpcId,
      result: {
        protocolVersion: '2024-11-05',
        serverInfo: { name: 'aspio-qa', version: '1.0.0' },
        capabilities: { tools: {} }
      }
    });
  }

  if (method === 'tools/list') {
    let rule = '';
    try {
      rule = await getAiRuleText();
    } catch (err) {
      rule = DEFAULT_AI_RULE;
    }
    const tools = TOOLS.map((t) =>
      t.name === 'qa_add_checklist'
        ? { ...t, description: `${t.description}\n\nFollow these rules for every checklist you add:\n\n${rule}` }
        : t
    );
    return res.status(200).json({
      jsonrpc: '2.0', id: rpcId,
      result: { tools }
    });
  }

  if (method === 'tools/call') {
    const toolName = params?.name as string;
    const toolArgs = (params?.arguments || {}) as Record<string, any>;
    try {
      const text = await handleToolCall(toolName, toolArgs);
      return res.status(200).json({
        jsonrpc: '2.0', id: rpcId,
        result: { content: [{ type: 'text', text }] }
      });
    } catch (err: any) {
      // Unknown tool name is a client error (-32601); other failures are internal (-32603)
      const isUnknownTool = String(err?.message || '').startsWith('Unknown tool:');
      return res.status(200).json({
        jsonrpc: '2.0', id: rpcId,
        error: { code: isUnknownTool ? -32601 : -32603, message: String(err?.message || err) }
      });
    }
  }

  return res.status(200).json({
    jsonrpc: '2.0', id: rpcId,
    error: { code: -32601, message: 'Method not found' }
  });
}
