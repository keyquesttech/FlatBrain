import express from 'express';
import crypto from 'crypto';
import { API_BASE, API_GROUPS, API_VERSION, scopeAllows } from './src/utils/apiCatalog.js';
import { calculateInvoice, parseAmount, round2 } from './src/utils/calculations.js';
import { migrateInvoiceKeys, migrateSettingsKeys } from './src/utils/legacyNames.js';

// FlatBrain's public API: one versioned, key-authenticated surface over every
// app's data, for scripts and other apps on the LAN. The panel's own pages
// keep using the bare /api/* routes (same origin, password-gated in the
// browser) — this router is the outside door, so it authenticates, rate
// limits, logs and answers in one envelope:
//
//   success  { ok: true, data: … }
//   failure  { ok: false, error: { code, message } }
//
// Every response carries the envelope, including errors from unknown paths,
// so a client never has to guess whether it got JSON.

const NO_AUTH_PATHS = new Set(['/', '/health']);

// Keys that are the panel's own book-keeping rather than someone's data —
// stripped from the documents the API hands out and ignored on writes.
const INTERNAL_RENT_KEYS = ['draftPayment', 'editingId'];

function ok(res, data, status = 200) {
  return res.status(status).json({ ok: true, data });
}

function fail(res, status, code, message) {
  return res.status(status).json({ ok: false, error: { code, message } });
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Body guard for the PUT/PATCH/POST handlers: one place to reject arrays,
// nulls and primitives before they reach a data file.
function wantObject(req, res, what = 'The body') {
  if (isPlainObject(req.body)) return req.body;
  fail(res, 400, 'invalid_body', `${what} must be a JSON object.`);
  return null;
}

function newId() {
  return `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

// ?paid=true|false filters, for both bill splitter invoices (paidDate) and
// rent periods (paymentDate). Anything else leaves the list alone.
function paidFilter(query, dateKey) {
  const want = String(query.paid ?? '').toLowerCase();
  if (want === 'true' || want === '1') return (row) => Boolean(row?.[dateKey]);
  if (want === 'false' || want === '0') return (row) => !row?.[dateKey];
  return null;
}

function limitOf(query, fallback = null) {
  const n = Number(query.limit);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function omit(obj, keys) {
  const out = { ...obj };
  keys.forEach((k) => delete out[k]);
  return out;
}

export function createApiRouter(deps) {
  const {
    store,
    readJSON,
    writeJSON,
    logEvent,
    files,
    defaults,
    readLogs,
    pruneEvents,
    backup,
    readRebootConfig,
    performReboot,
    buildSystemStats,
    getTempHistory,
    flatmateNamesFromSettings
  } = deps;

  const router = express.Router();

  const readDoc = (file, fallback) => readJSON(file, fallback);

  // ---- CORS + no-store ----
  // Authentication is a header, never a cookie, so a wildcard origin can't be
  // used to ride someone's session: a browser app has to hold a real key to
  // get anything. That makes the API usable from other apps' front-ends
  // without a proxy, which is the whole point of it.
  router.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, X-API-Key, Content-Type');
    res.setHeader('Access-Control-Max-Age', '86400');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-FlatBrain-API', String(API_VERSION));
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });

  // ---- Authentication ----
  // Authorization: Bearer fb_… is the documented form; X-API-Key and
  // ?api_key= are there for the clients (shell one-liners, webhooks, home
  // automations) that can only send one of those.
  function tokenFrom(req) {
    const auth = req.get('authorization') || '';
    const bearer = auth.match(/^Bearer\s+(\S+)$/i);
    if (bearer) return bearer[1];
    const header = req.get('x-api-key');
    if (header) return header.trim();
    if (typeof req.query.api_key === 'string') return req.query.api_key.trim();
    return '';
  }

  router.use((req, res, next) => {
    // req.path inside a mounted router is relative to the mount point
    if (NO_AUTH_PATHS.has(req.path)) return next();

    const token = tokenFrom(req);
    if (!token) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="FlatBrain API"');
      return fail(res, 401, 'no_key', 'Send an API key as "Authorization: Bearer <key>". Create one in Settings → API.');
    }
    const found = store.verify(token);
    if (!found) {
      logEvent('API', 'Rejected an unknown key', undefined, true);
      return fail(res, 401, 'bad_key', 'That API key is not valid.');
    }
    if (found.disabled) {
      return fail(res, 403, 'key_disabled', 'That API key is turned off. Switch it back on in Settings → API.');
    }
    const limit = store.rateLimit(found.key.id);
    res.setHeader('X-RateLimit-Limit', String(store.limitPerMinute));
    res.setHeader('X-RateLimit-Remaining', String(limit.remaining));
    if (!limit.ok) {
      res.setHeader('Retry-After', '60');
      return fail(res, 429, 'rate_limited', `More than ${store.limitPerMinute} requests in a minute — slow down.`);
    }
    store.noteUse(found.key);
    req.apiKey = found.key;
    next();
  });

  // ---- Scope gate ----
  // A route declares what it needs; read keys can't write and write keys
  // can't reboot the Pi.
  const need = (scope) => (req, res, next) => {
    if (scopeAllows(req.apiKey?.scope, scope)) return next();
    return fail(res, 403, 'insufficient_scope',
      `This endpoint needs a key with "${scope}" scope — "${req.apiKey?.scope}" is not enough.`);
  };

  // Mutations through the API land in the activity log like any other
  // change, named by the key that made them so the Logs view shows who.
  const noteWrite = (req, appName, action, detail) =>
    logEvent(appName, action, [detail, `via API key "${req.apiKey?.label || req.apiKey?.prefix}"`].filter(Boolean).join(' · '), true);

  // ================= Discovery =================

  router.get('/', (req, res) => {
    ok(res, {
      name: 'FlatBrain API',
      version: API_VERSION,
      base: API_BASE,
      auth: {
        header: 'Authorization: Bearer <key>',
        alternatives: ['X-API-Key: <key>', '?api_key=<key>'],
        scopes: ['read', 'write', 'admin'],
        note: 'Create and revoke keys in the panel under Settings → API.'
      },
      envelope: { success: '{ ok: true, data }', failure: '{ ok: false, error: { code, message } }' },
      rateLimit: { perMinute: store.limitPerMinute, scope: 'per key' },
      groups: API_GROUPS.map((g) => ({
        app: g.app,
        description: g.desc,
        endpoints: g.endpoints.map((e) => ({
          method: e.method,
          path: `${API_BASE}${e.path === '/' ? '' : e.path}`,
          scope: e.scope,
          description: e.desc
        }))
      }))
    });
  });

  router.get('/health', (req, res) => {
    ok(res, {
      status: 'ok',
      version: API_VERSION,
      time: new Date().toISOString(),
      uptimeSec: Math.round(process.uptime())
    });
  });

  router.get('/whoami', need('read'), (req, res) => {
    const k = req.apiKey;
    ok(res, {
      label: k.label,
      prefix: k.prefix,
      scope: k.scope,
      createdAt: k.createdAt,
      requests: k.requests,
      rateLimit: { perMinute: store.limitPerMinute, remaining: Number(res.getHeader('X-RateLimit-Remaining')) }
    });
  });

  // The one call that answers "how is the flat doing?" — meant for a
  // dashboard widget or a phone shortcut that wants a single round trip.
  router.get('/overview', need('read'), async (req, res) => {
    const settings = readDoc(files.settings, defaults.settings);
    const names = flatmateNamesFromSettings(settings);
    const draft = readDoc(files.draft, defaults.draft);
    const history = readDoc(files.history, []);
    const rent = readDoc(files.rent, defaults.rent);
    const payments = Array.isArray(rent?.payments) ? rent.payments : [];
    const draftCalc = calculateInvoice(migrateInvoiceKeys(draft) || {});
    const unpaidBills = history.filter((inv) => !inv?.paidDate);
    const unpaidRent = payments.filter((p) => !p?.paymentDate);
    const stats = await buildSystemStats();

    ok(res, {
      flat: {
        hub: settings?.hub?.name || 'FlatBrain',
        currency: settings?.currency || 'GBP',
        flatmates: names
      },
      billsplitter: {
        draftPeriod: draft?.period || '',
        draftDueDate: draft?.dueDate || '',
        draftGrandTotal: draftCalc.grandTotal,
        draftNetTransfer: draftCalc.netTransfer,
        savedInvoices: history.length,
        unpaidInvoices: unpaidBills.length,
        unpaidTotal: round2(unpaidBills.reduce((s, inv) => round2(s + parseAmount(inv?.netTotal)), 0)),
        latestPeriod: history[0]?.period || ''
      },
      rent: {
        lodger: rent?.lodger || '',
        periods: payments.length,
        unpaidPeriods: unpaidRent.length,
        outstanding: round2(unpaidRent.reduce((s, p) => round2(s + parseAmount(p?.amount)), 0)),
        nextDue: nextRentDue(payments)
      },
      server: {
        hostname: stats.hostname,
        uptimeSec: stats.uptimeSec,
        tempC: stats.tempC,
        cpuPercent: stats.cpu?.percent ?? null,
        memoryPercent: stats.memory?.total
          ? Math.round((stats.memory.used / stats.memory.total) * 100)
          : null,
        diskPercent: stats.disk?.percent ?? null
      },
      backup: (() => {
        const s = backup.status();
        return { device: s?.device?.label || null, lastSuccess: s?.config?.lastSuccess || 0, frequency: s?.config?.frequency || null };
      })()
    });
  });

  // ================= Bill Splitter =================

  router.get('/billsplitter/draft', need('read'), (req, res) => {
    ok(res, migrateInvoiceKeys(readDoc(files.draft, defaults.draft)));
  });

  router.put('/billsplitter/draft', need('write'), (req, res) => {
    const body = wantObject(req, res, 'The draft');
    if (!body) return;
    const next = migrateInvoiceKeys(body);
    writeJSON(files.draft, next);
    noteWrite(req, 'Bill Splitter', 'Draft replaced');
    ok(res, next);
  });

  router.patch('/billsplitter/draft', need('write'), (req, res) => {
    const body = wantObject(req, res, 'The changes');
    if (!body) return;
    const merged = { ...readDoc(files.draft, defaults.draft), ...migrateInvoiceKeys(body) };
    writeJSON(files.draft, merged);
    noteWrite(req, 'Bill Splitter', 'Draft updated');
    ok(res, merged);
  });

  router.post('/billsplitter/draft/reset', need('write'), (req, res) => {
    writeJSON(files.draft, defaults.draft);
    noteWrite(req, 'Bill Splitter', 'Draft reset');
    ok(res, defaults.draft);
  });

  router.get('/billsplitter/draft/calculation', need('read'), (req, res) => {
    const draft = migrateInvoiceKeys(readDoc(files.draft, defaults.draft)) || {};
    ok(res, { period: draft.period || '', calculation: calculateInvoice(draft) });
  });

  // Settle a draft the caller posts without touching the saved one — for a
  // "what would this month cost?" calculator somewhere else.
  router.post('/billsplitter/calculate', need('read'), (req, res) => {
    const body = wantObject(req, res, 'The draft to calculate');
    if (!body) return;
    ok(res, { calculation: calculateInvoice(migrateInvoiceKeys(body)) });
  });

  router.get('/billsplitter/history', need('read'), (req, res) => {
    let history = readDoc(files.history, []);
    if (!Array.isArray(history)) history = [];
    const filter = paidFilter(req.query, 'paidDate');
    if (filter) history = history.filter(filter);
    const limit = limitOf(req.query);
    ok(res, {
      count: history.length,
      invoices: limit ? history.slice(0, limit) : history
    });
  });

  router.get('/billsplitter/history/:id', need('read'), (req, res) => {
    const history = readDoc(files.history, []);
    const invoice = (Array.isArray(history) ? history : []).find((inv) => inv?.id === req.params.id);
    if (!invoice) return fail(res, 404, 'not_found', 'No saved invoice with that id.');
    ok(res, { invoice, calculation: calculateInvoice(migrateInvoiceKeys(invoice)) });
  });

  // Upsert by id, exactly like the panel's own save: a retried request
  // replaces rather than duplicates.
  router.post('/billsplitter/history', need('write'), (req, res) => {
    const body = wantObject(req, res, 'The invoice');
    if (!body) return;
    const invoice = migrateInvoiceKeys(body);
    if (!invoice.id) invoice.id = newId();
    if (!Number.isFinite(invoice.timestamp)) invoice.timestamp = Date.now();
    const history = Array.isArray(readDoc(files.history, [])) ? readDoc(files.history, []) : [];
    const replacing = history.some((inv) => inv?.id === invoice.id);
    const updated = [invoice, ...history.filter((inv) => inv?.id !== invoice.id)]
      .sort((a, b) => (b?.timestamp || 0) - (a?.timestamp || 0));
    writeJSON(files.history, updated);
    noteWrite(req, 'Bill Splitter', replacing ? 'Invoice updated in history' : 'Invoice saved to history', invoice.period);
    ok(res, { invoice, replaced: replacing, count: updated.length }, replacing ? 200 : 201);
  });

  router.patch('/billsplitter/history/:id', need('write'), (req, res) => {
    const body = wantObject(req, res, 'The changes');
    if (!body) return;
    const history = Array.isArray(readDoc(files.history, [])) ? readDoc(files.history, []) : [];
    const current = history.find((inv) => inv?.id === req.params.id);
    if (!current) return fail(res, 404, 'not_found', 'No saved invoice with that id.');
    // The id is the handle the caller used to get here; a PATCH never moves it.
    const merged = { ...current, ...migrateInvoiceKeys(body), id: current.id };
    writeJSON(files.history, history.map((inv) => (inv?.id === current.id ? merged : inv)));
    noteWrite(req, 'Bill Splitter', 'Invoice updated in history', merged.period);
    ok(res, merged);
  });

  router.delete('/billsplitter/history/:id', need('write'), (req, res) => {
    const history = Array.isArray(readDoc(files.history, [])) ? readDoc(files.history, []) : [];
    const gone = history.find((inv) => inv?.id === req.params.id);
    if (!gone) return fail(res, 404, 'not_found', 'No saved invoice with that id.');
    writeJSON(files.history, history.filter((inv) => inv?.id !== gone.id));
    noteWrite(req, 'Bill Splitter', 'Invoice deleted from history', gone.period);
    ok(res, { deleted: gone.id, count: history.length - 1 });
  });

  router.get('/billsplitter/summary', need('read'), (req, res) => {
    const settings = readDoc(files.settings, defaults.settings);
    const draft = migrateInvoiceKeys(readDoc(files.draft, defaults.draft)) || {};
    const history = Array.isArray(readDoc(files.history, [])) ? readDoc(files.history, []) : [];
    const calc = calculateInvoice(draft);
    const unpaid = history.filter((inv) => !inv?.paidDate);
    const names = flatmateNamesFromSettings(settings);
    ok(res, {
      currency: settings?.currency || 'GBP',
      flatmates: names,
      draft: {
        period: draft.period || '',
        dueDate: draft.dueDate || '',
        billsTotal: calc.billsTotal,
        extrasTotal: calc.extrasTotal,
        grandTotal: calc.grandTotal,
        flatmate1TotalDue: calc.flatmate1TotalDue,
        flatmate2TotalDue: calc.flatmate2TotalDue,
        // Positive: flatmate 2 transfers to flatmate 1. Negative: the reverse.
        netTransfer: calc.netTransfer,
        splitPercent: calc.splitPercent
      },
      history: {
        count: history.length,
        unpaid: unpaid.length,
        unpaidTotal: round2(unpaid.reduce((s, inv) => round2(s + parseAmount(inv?.netTotal)), 0)),
        lifetimeTotal: round2(history.reduce((s, inv) => round2(s + parseAmount(inv?.netTotal)), 0)),
        periods: history.slice(0, 12).map((inv) => ({
          id: inv?.id,
          period: inv?.period || '',
          total: parseAmount(inv?.netTotal),
          paidDate: inv?.paidDate || '',
          timestamp: inv?.timestamp || 0
        }))
      }
    });
  });

  // ================= Rent =================

  const readRent = () => {
    const rent = readDoc(files.rent, defaults.rent);
    return isPlainObject(rent) ? rent : { ...defaults.rent };
  };

  router.get('/rent', need('read'), (req, res) => {
    ok(res, omit(readRent(), INTERNAL_RENT_KEYS));
  });

  router.put('/rent', need('write'), (req, res) => {
    const body = wantObject(req, res, 'The rent document');
    if (!body) return;
    // The in-progress period and which row the page is editing belong to the
    // panel's UI, so a replacing write leaves them as they are.
    const current = readRent();
    const next = { ...omit(body, INTERNAL_RENT_KEYS) };
    INTERNAL_RENT_KEYS.forEach((k) => { if (k in current) next[k] = current[k]; });
    writeJSON(files.rent, next);
    noteWrite(req, 'Rent', 'Rent data replaced');
    ok(res, omit(next, INTERNAL_RENT_KEYS));
  });

  router.patch('/rent', need('write'), (req, res) => {
    const body = wantObject(req, res, 'The changes');
    if (!body) return;
    const merged = { ...readRent(), ...omit(body, INTERNAL_RENT_KEYS) };
    writeJSON(files.rent, merged);
    noteWrite(req, 'Rent', 'Rent data updated');
    ok(res, omit(merged, INTERNAL_RENT_KEYS));
  });

  const rentPayments = (rent) => (Array.isArray(rent?.payments) ? rent.payments : []);

  router.get('/rent/payments', need('read'), (req, res) => {
    let payments = rentPayments(readRent());
    const filter = paidFilter(req.query, 'paymentDate');
    if (filter) payments = payments.filter(filter);
    const limit = limitOf(req.query);
    ok(res, { count: payments.length, payments: limit ? payments.slice(0, limit) : payments });
  });

  router.get('/rent/payments/:id', need('read'), (req, res) => {
    const payment = rentPayments(readRent()).find((p) => p?.id === req.params.id);
    if (!payment) return fail(res, 404, 'not_found', 'No rent period with that id.');
    ok(res, payment);
  });

  router.post('/rent/payments', need('write'), (req, res) => {
    const body = wantObject(req, res, 'The period');
    if (!body) return;
    const rent = readRent();
    const payment = {
      id: typeof body.id === 'string' && body.id ? body.id : newId(),
      paymentDate: body.paymentDate || '',
      periodFrom: body.periodFrom || '',
      periodTo: body.periodTo || '',
      amount: body.amount ?? '',
      dueDate: body.dueDate || ''
    };
    const payments = rentPayments(rent);
    const replacing = payments.some((p) => p?.id === payment.id);
    const next = replacing
      ? payments.map((p) => (p?.id === payment.id ? payment : p))
      : [...payments, payment];
    // Chronological, like the page's own list
    next.sort((a, b) => String(a?.periodFrom || '').localeCompare(String(b?.periodFrom || '')));
    writeJSON(files.rent, { ...rent, payments: next });
    noteWrite(req, 'Rent', replacing ? 'Rent period updated' : 'Rent period filed', payment.periodFrom);
    ok(res, payment, replacing ? 200 : 201);
  });

  router.patch('/rent/payments/:id', need('write'), (req, res) => {
    const body = wantObject(req, res, 'The changes');
    if (!body) return;
    const rent = readRent();
    const payments = rentPayments(rent);
    const current = payments.find((p) => p?.id === req.params.id);
    if (!current) return fail(res, 404, 'not_found', 'No rent period with that id.');
    const merged = { ...current, ...body, id: current.id };
    writeJSON(files.rent, { ...rent, payments: payments.map((p) => (p?.id === current.id ? merged : p)) });
    noteWrite(req, 'Rent', merged.paymentDate && !current.paymentDate ? 'Rent period marked paid' : 'Rent period updated', merged.periodFrom);
    ok(res, merged);
  });

  router.delete('/rent/payments/:id', need('write'), (req, res) => {
    const rent = readRent();
    const payments = rentPayments(rent);
    const gone = payments.find((p) => p?.id === req.params.id);
    if (!gone) return fail(res, 404, 'not_found', 'No rent period with that id.');
    writeJSON(files.rent, { ...rent, payments: payments.filter((p) => p?.id !== gone.id) });
    noteWrite(req, 'Rent', 'Rent period deleted', gone.periodFrom);
    ok(res, { deleted: gone.id, count: payments.length - 1 });
  });

  router.get('/rent/summary', need('read'), (req, res) => {
    const settings = readDoc(files.settings, defaults.settings);
    const rent = readRent();
    const payments = rentPayments(rent);
    const paid = payments.filter((p) => p?.paymentDate);
    const unpaid = payments.filter((p) => !p?.paymentDate);
    const sum = (rows) => round2(rows.reduce((s, p) => round2(s + parseAmount(p?.amount)), 0));
    ok(res, {
      currency: settings?.currency || 'GBP',
      lodger: rent.lodger || '',
      deposit: parseAmount(rent.deposit),
      tenancy: { startDate: rent.startDate || '', endDate: rent.endDate || '' },
      unitRent: parseAmount(rent.unitRent),
      unitPeriod: rent.unitPeriod || 'month',
      periods: { total: payments.length, paid: paid.length, unpaid: unpaid.length },
      totals: { paid: sum(paid), outstanding: sum(unpaid), lifetime: sum(payments) },
      nextDue: nextRentDue(payments)
    });
  });

  // ================= Invoice generator =================

  const readGen = () => {
    const doc = readDoc(files.invoices, defaults.invoices);
    return isPlainObject(doc) ? doc : { ...defaults.invoices };
  };

  router.get('/invoices', need('read'), (req, res) => ok(res, readGen()));

  router.put('/invoices', need('write'), (req, res) => {
    const body = wantObject(req, res, 'The invoice document');
    if (!body) return;
    writeJSON(files.invoices, body);
    noteWrite(req, 'Invoice generator', 'Invoice replaced');
    ok(res, body);
  });

  router.patch('/invoices', need('write'), (req, res) => {
    const body = wantObject(req, res, 'The changes');
    if (!body) return;
    const merged = { ...readGen(), ...body };
    writeJSON(files.invoices, merged);
    noteWrite(req, 'Invoice generator', 'Invoice updated');
    ok(res, merged);
  });

  // The generator has no saved totals of its own (it is download-only), so
  // the API adds the sum a caller would otherwise have to work out itself.
  router.get('/invoices/total', need('read'), (req, res) => {
    const doc = readGen();
    const items = Array.isArray(doc.items) ? doc.items : [];
    ok(res, {
      title: doc.title || '',
      dueDate: doc.dueDate || '',
      lines: items.length,
      total: round2(items.reduce((s, i) => round2(s + parseAmount(i?.amount)), 0)),
      items: items.map((i) => ({
        id: i?.id,
        thing: i?.thing || '',
        units: i?.units ?? '',
        amount: parseAmount(i?.amount)
      }))
    });
  });

  // ================= Bank accounts =================

  const readAccountsDoc = () => {
    const doc = readDoc(files.payments, defaults.payments);
    return isPlainObject(doc) ? doc : { ...defaults.payments };
  };
  const accountsOf = (doc) => (Array.isArray(doc?.accounts) ? doc.accounts : []);

  const accountFrom = (body, id) => ({
    id,
    label: body.label || '',
    name: body.name || '',
    bankName: body.bankName || '',
    sortCode: body.sortCode || '',
    accountNumber: body.accountNumber || ''
  });

  router.get('/accounts', need('read'), (req, res) => {
    const accounts = accountsOf(readAccountsDoc());
    ok(res, { count: accounts.length, accounts });
  });

  router.get('/accounts/:id', need('read'), (req, res) => {
    const account = accountsOf(readAccountsDoc()).find((a) => a?.id === req.params.id);
    if (!account) return fail(res, 404, 'not_found', 'No bank account with that id.');
    ok(res, account);
  });

  router.post('/accounts', need('write'), (req, res) => {
    const body = wantObject(req, res, 'The account');
    if (!body) return;
    const doc = readAccountsDoc();
    const account = accountFrom(body, typeof body.id === 'string' && body.id ? body.id : newId());
    const accounts = accountsOf(doc);
    const replacing = accounts.some((a) => a?.id === account.id);
    writeJSON(files.payments, {
      ...doc,
      accounts: replacing ? accounts.map((a) => (a?.id === account.id ? account : a)) : [...accounts, account]
    });
    noteWrite(req, 'Settings', replacing ? 'Bank account updated' : 'Bank account added', account.label);
    ok(res, account, replacing ? 200 : 201);
  });

  router.put('/accounts/:id', need('write'), (req, res) => {
    const body = wantObject(req, res, 'The account');
    if (!body) return;
    const doc = readAccountsDoc();
    const accounts = accountsOf(doc);
    if (!accounts.some((a) => a?.id === req.params.id)) {
      return fail(res, 404, 'not_found', 'No bank account with that id.');
    }
    const account = accountFrom(body, req.params.id);
    writeJSON(files.payments, { ...doc, accounts: accounts.map((a) => (a?.id === account.id ? account : a)) });
    noteWrite(req, 'Settings', 'Bank account updated', account.label);
    ok(res, account);
  });

  router.delete('/accounts/:id', need('write'), (req, res) => {
    const doc = readAccountsDoc();
    const accounts = accountsOf(doc);
    const gone = accounts.find((a) => a?.id === req.params.id);
    if (!gone) return fail(res, 404, 'not_found', 'No bank account with that id.');
    writeJSON(files.payments, { ...doc, accounts: accounts.filter((a) => a?.id !== gone.id) });
    noteWrite(req, 'Settings', 'Bank account deleted', gone.label);
    ok(res, { deleted: gone.id, count: accounts.length - 1 });
  });

  // ================= Settings =================
  // Writes here change who can reach the panel without a password (the hub
  // tiles are the whole access list), so they want an admin key.

  router.get('/settings', need('read'), (req, res) => {
    ok(res, migrateSettingsKeys(readDoc(files.settings, defaults.settings)));
  });

  router.put('/settings', need('admin'), (req, res) => {
    const body = wantObject(req, res, 'The settings document');
    if (!body) return;
    const settings = migrateSettingsKeys(body);
    writeJSON(files.settings, settings);
    noteWrite(req, 'Settings', 'Panel settings replaced');
    ok(res, settings);
  });

  router.patch('/settings', need('admin'), (req, res) => {
    const body = wantObject(req, res, 'The changes');
    if (!body) return;
    const current = migrateSettingsKeys(readDoc(files.settings, defaults.settings)) || {};
    const settings = migrateSettingsKeys({
      ...current,
      ...body,
      // One level of merge for the two nested sections, so a caller can set
      // just the currency or just the hub name without clearing the rest.
      ...(isPlainObject(body.names) ? { names: { ...current.names, ...body.names } } : {}),
      ...(isPlainObject(body.hub)
        ? { hub: { ...current.hub, ...body.hub, ...(isPlainObject(body.hub.tiles) ? { tiles: { ...current.hub?.tiles, ...body.hub.tiles } } : {}) } }
        : {})
    });
    writeJSON(files.settings, settings);
    noteWrite(req, 'Settings', 'Panel settings updated');
    ok(res, settings);
  });

  // ================= Logs =================

  router.get('/logs', need('read'), (req, res) => {
    const logs = readLogs();
    let events = pruneEvents(logs.events, logs.retentionDays);
    const appName = typeof req.query.app === 'string' ? req.query.app.toLowerCase() : '';
    if (appName) events = events.filter((e) => String(e.app || '').toLowerCase() === appName);
    const since = Number(req.query.since);
    if (Number.isFinite(since)) events = events.filter((e) => (e.lastT || e.t) >= since);
    const limit = limitOf(req.query, 200);
    ok(res, {
      retentionDays: logs.retentionDays,
      count: events.length,
      events: events.slice(0, limit)
    });
  });

  // So an outside script's own milestones ("boiler serviced", "meter read")
  // land in the same record as the panel's. The app name is fixed to API —
  // a client can't pass itself off as the backup scheduler.
  router.post('/logs', need('write'), (req, res) => {
    const body = wantObject(req, res, 'The event');
    if (!body) return;
    const action = String(body.action || '').trim().slice(0, 120);
    if (!action) return fail(res, 400, 'invalid_body', 'The event needs an "action" string.');
    const detail = String(body.detail || '').trim().slice(0, 200);
    logEvent('API', action, [detail, `key "${req.apiKey.label || req.apiKey.prefix}"`].filter(Boolean).join(' · '));
    ok(res, { logged: true, action }, 201);
  });

  router.delete('/logs', need('admin'), (req, res) => {
    const logs = readLogs();
    writeJSON(files.logs, { retentionDays: logs.retentionDays, events: [] });
    logEvent('API', 'Log cleared', `key "${req.apiKey.label || req.apiKey.prefix}"`);
    ok(res, { cleared: true });
  });

  // ================= Server =================

  router.get('/system/stats', need('read'), async (req, res) => {
    ok(res, await buildSystemStats());
  });

  router.get('/system/temp-history', need('read'), (req, res) => {
    const history = getTempHistory();
    ok(res, { count: history.length, history });
  });

  router.get('/backup/status', need('read'), (req, res) => {
    try {
      ok(res, backup.status());
    } catch (err) {
      fail(res, 500, 'backup_error', err.message);
    }
  });

  router.post('/backup/run', need('admin'), (req, res) => {
    const result = backup.performBackup();
    logEvent('Backup', result.success ? 'Backup run from the API' : 'API backup failed',
      result.success ? `key "${req.apiKey.label || req.apiKey.prefix}"` : result.error);
    if (!result.success) return fail(res, 409, 'backup_failed', result.error || 'The backup did not run.');
    ok(res, result);
  });

  router.get('/reboot/status', need('read'), (req, res) => {
    ok(res, { config: readRebootConfig(), uptimeSec: Math.round(process.uptime()) });
  });

  router.post('/reboot/now', need('admin'), (req, res) => {
    logEvent('Reboots', 'Reboot triggered from the API', `key "${req.apiKey.label || req.apiKey.prefix}"`);
    ok(res, performReboot('API'));
  });

  // ---- Anything else under /api/v1 ----
  // A JSON 404 in the envelope, with a pointer at the discovery document, so
  // a mistyped path never returns the React app's index.html.
  router.use((req, res) => {
    fail(res, 404, 'unknown_endpoint', `No ${req.method} ${API_BASE}${req.path === '/' ? '' : req.path} — GET ${API_BASE} lists every endpoint.`);
  });

  return router;
}

// The earliest unpaid period, by due date and then period start — what a
// "rent due" widget wants.
function nextRentDue(payments) {
  const unpaid = (Array.isArray(payments) ? payments : [])
    .filter((p) => p && !p.paymentDate)
    .sort((a, b) =>
      String(a.dueDate || a.periodFrom || '').localeCompare(String(b.dueDate || b.periodFrom || '')));
  const next = unpaid[0];
  if (!next) return null;
  return {
    id: next.id,
    periodFrom: next.periodFrom || '',
    periodTo: next.periodTo || '',
    dueDate: next.dueDate || '',
    amount: parseAmount(next.amount)
  };
}
