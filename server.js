import express from 'express';
import compression from 'compression';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { fileURLToPath } from 'url';
import { createBackupManager } from './backup.js';
import { createApiKeyStore } from './api-keys.js';
import { createApiRouter } from './api-router.js';
import { API_SCOPES } from './src/utils/apiCatalog.js';
import { DEFAULT_NAMES } from './src/utils/defaults.js';
import { migrateHistoryKeys, migrateInvoiceKeys, migrateSettingsKeys } from './src/utils/legacyNames.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.disable('x-powered-by');
// Gzip responses (JS/CSS/HTML/JSON) — cuts transfer to phones on slow
// Wi-Fi to roughly a third; negligible CPU for a Pi 4 serving two users.
app.use(compression());
app.use(express.json({ limit: '512kb' }));

// FlatBrain app namespaces: /api/billsplitter/* is the canonical path for
// the bill splitter API. The bare /api/* routes below stay reachable for
// back-compat, so this middleware just strips the app prefix.
app.use((req, res, next) => {
  if (req.url.startsWith('/api/billsplitter/')) {
    req.url = req.url.replace('/api/billsplitter/', '/api/');
  }
  next();
});

// A plain-object body check: rejects null, arrays and primitives so a bad
// client can't overwrite draft.json/history.json with unusable data.
function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

const DIST_DIR = path.join(__dirname, 'dist');
const DRAFT_FILE = path.join(__dirname, 'draft.json');
const HISTORY_FILE = path.join(__dirname, 'history.json');
const PASSWORD_FILE = path.join(__dirname, 'password.txt');
const DEFAULT_PASSWORD = 'change-me';

const defaultDraft = {
  period: '',
  dueDate: '',
  names: { flatmate1: 'Flatmate 1', flatmate2: 'Flatmate 2' },
  bills: [
    { id: '1', thing: 'Broadband', amount: '' },
    { id: '2', thing: 'Electricity', amount: '' },
    { id: '3', thing: 'Heating', amount: '' },
    { id: '4', thing: 'Water', amount: '' }
  ],
  flatmate1Extras: [],
  flatmate2Extras: [],
  flatmate1FullPriceExtras: [],
  flatmate2FullPriceExtras: [],
  flatmate1Note: '',
  flatmate2Note: '',
  flatmate1Discounts: [],
  flatmate2Discounts: [],
  splitPercent: 50,
  bankDetails: {
    name: 'Your Name',
    bankName: 'Your Bank',
    sortCode: '00-00-00',
    accountNumber: '00000000'
  }
};

function readJSON(file, fallback) {
  try {
    if (fs.existsSync(file)) {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
  } catch (err) {
    console.error(`Error reading ${file}:`, err);
  }
  return fallback;
}

// Write to a temp file and rename so a power cut mid-write (common enough on a
// Pi with an SD card) can't leave a half-written, corrupt JSON file behind.
function writeJSON(file, data) {
  try {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
  } catch (err) {
    console.error(`Error writing ${file}:`, err);
  }
}

// Reads the password from password.txt so it can be changed by editing that file.
// If the file is missing, it is recreated with the default password.
function getPassword() {
  try {
    if (fs.existsSync(PASSWORD_FILE)) {
      const pw = fs.readFileSync(PASSWORD_FILE, 'utf8').trim();
      if (pw) return pw;
    } else {
      fs.writeFileSync(PASSWORD_FILE, DEFAULT_PASSWORD + '\n');
    }
  } catch (err) {
    console.error('Error reading password file:', err);
  }
  return DEFAULT_PASSWORD;
}

// ---- Activity log (the Logs app) ----
// Everything notable the server does gets an event: log-ins, saves,
// settings, backups, reboots. Rapid repeats of the same action (the
// debounced draft writes) coalesce into one counted event, so the log
// stays readable and SD-card writes stay sane.
const LOGS_FILE = path.join(__dirname, 'logs.json');
const LOG_MAX_EVENTS = 2000;
const LOG_COALESCE_MS = 10 * 60 * 1000;
const LOG_RETENTION_CHOICES = [7, 30, 90, 365];

function readLogs() {
  const logs = readJSON(LOGS_FILE, null) || {};
  return {
    retentionDays: LOG_RETENTION_CHOICES.includes(logs.retentionDays) ? logs.retentionDays : 30,
    events: Array.isArray(logs.events) ? logs.events : []
  };
}

function pruneEvents(events, retentionDays) {
  const cutoff = Date.now() - retentionDays * 86400000;
  return events.filter((e) => (e.lastT || e.t) >= cutoff).slice(0, LOG_MAX_EVENTS);
}

function logEvent(appName, action, detail, coalesce = false) {
  try {
    const logs = readLogs();
    const now = Date.now();
    const top = logs.events[0];
    if (coalesce && top && top.app === appName && top.action === action &&
        (top.detail || '') === (detail || '') && now - (top.lastT || top.t) < LOG_COALESCE_MS) {
      top.count = (top.count || 1) + 1;
      top.lastT = now;
    } else {
      logs.events.unshift({ t: now, app: appName, action, ...(detail ? { detail } : {}) });
    }
    logs.events = pruneEvents(logs.events, logs.retentionDays);
    writeJSON(LOGS_FILE, logs);
  } catch (err) {
    console.error('Error writing the activity log:', err);
  }
}

app.get('/api/logs', (req, res) => {
  const logs = readLogs();
  logs.events = pruneEvents(logs.events, logs.retentionDays);
  res.json(logs);
});

app.put('/api/logs/config', (req, res) => {
  const days = Number(req.body?.retentionDays);
  if (!LOG_RETENTION_CHOICES.includes(days)) {
    return res.status(400).json({ success: false, error: 'retentionDays must be one of 7, 30, 90 or 365' });
  }
  const logs = readLogs();
  logs.retentionDays = days;
  logs.events = pruneEvents(logs.events, days);
  writeJSON(LOGS_FILE, logs);
  logEvent('Logs', `Retention set to ${days} days`);
  res.json({ success: true, retentionDays: days });
});

app.delete('/api/logs', (req, res) => {
  const logs = readLogs();
  writeJSON(LOGS_FILE, { retentionDays: logs.retentionDays, events: [] });
  logEvent('Logs', 'Log cleared');
  res.json({ success: true });
});

// API Routes

// Where an auth event happened, in the panel's own words — the log detail
// for log-ins and guest visits. The flatmate pages and the hub carry the
// display names picked in Settings, read fresh so renames show up in new
// lines. Unknown keys give no detail, so nothing a client sends can put
// arbitrary text in the log.
// The flatmate display names out of a settings document, server-side —
// panelSettings.js does the same for the browser, but it keeps the current
// names in module state that only the client ever fills.
function flatmateNamesFromSettings(s) {
  return {
    flatmate1: (typeof s?.names?.flatmate1 === 'string' && s.names.flatmate1.trim()) || DEFAULT_NAMES.flatmate1,
    flatmate2: (typeof s?.names?.flatmate2 === 'string' && s.names.flatmate2.trim()) || DEFAULT_NAMES.flatmate2
  };
}

function pageDisplayName(key) {
  if (typeof key !== 'string') return null;
  const s = readJSON(SETTINGS_FILE, defaultSettings);
  const { flatmate1: name1, flatmate2: name2 } = flatmateNamesFromSettings(s);
  const hub = (typeof s?.hub?.name === 'string' && s.hub.name.trim()) || 'FlatBrain';
  const names = {
    dashboard: 'Dashboard',
    hub: `${hub} hub`,
    billsplitter: 'Bill Splitter page',
    history: 'Bills history page',
    flatmate1: `${name1}'s bills page`,
    flatmate2: `${name2}'s bills page`,
    rent: 'Rent page',
    invoices: 'Invoice generator page',
    settings: 'Settings page'
  };
  return Object.prototype.hasOwnProperty.call(names, key) ? names[key] : null;
}

app.post('/api/login', (req, res) => {
  const { password, page } = req.body || {};
  const success = password === getPassword();
  // Failed attempts coalesce so a guessing spree shows as one counted line
  logEvent('Auth', success ? 'Logged in' : 'Failed log-in attempt', pageDisplayName(page) || undefined, !success);
  res.json({ success });
});

// Guest log-ins: the lock screen's Guest login button (viaGate) and any
// password-free page opening in a browser that isn't logged in. Coalesced
// so a guest browsing around shows as a few counted lines, not a flood.
app.post('/api/login/guest', (req, res) => {
  const { page, viaGate } = req.body || {};
  const name = pageDisplayName(page);
  logEvent('Auth', 'Guest log-in', name ? (viaGate ? `${name} lock screen` : name) : undefined, true);
  res.json({ success: true });
});

// Logging out is client-side (the button clears the gate's storage) —
// this beacon exists purely so the log shows it happened.
app.post('/api/logout', (req, res) => {
  logEvent('Auth', 'Logged out');
  res.json({ success: true });
});

// Change the shared password (managed from Settings). LAN-only panel, so
// setting a new password doesn't ask for the old one. The new one is
// trimmed like getPassword() trims the file, and written tmp+rename so a
// power cut can't leave an empty password.txt behind.
app.post('/api/password', (req, res) => {
  const { newPassword } = req.body || {};
  if (typeof newPassword !== 'string') {
    return res.status(400).json({ success: false, error: 'The new password is required' });
  }
  const next = newPassword.trim();
  if (next.length < 4 || next.length > 200 || /[\r\n]/.test(next)) {
    return res.json({ success: false, error: 'The new password needs 4–200 characters on a single line.' });
  }
  try {
    const tmp = `${PASSWORD_FILE}.tmp`;
    fs.writeFileSync(tmp, next + '\n');
    fs.renameSync(tmp, PASSWORD_FILE);
  } catch (err) {
    console.error('Error writing password file:', err);
    return res.status(500).json({ success: false, error: 'Could not write the password file' });
  }
  logEvent('Settings', 'Password changed');
  res.json({ success: true });
});

// ---- API keys (Settings → API) ----
// The keys that open the public API at /api/v1. Managed from the panel like
// the password: these routes sit on the same LAN-only, password-gated side
// as the rest of /api, so they are NOT themselves key-authenticated — a key
// can never mint another key.
const API_KEYS_FILE = path.join(__dirname, 'api-keys.json');
const apiKeyStore = createApiKeyStore({ file: API_KEYS_FILE, readJSON, writeJSON });
const API_SCOPE_VALUES = API_SCOPES.map((s) => s.value);

app.get('/api/apikeys', (req, res) => {
  res.json({ keys: apiKeyStore.list(), limitPerMinute: apiKeyStore.limitPerMinute });
});

// The one and only time the full token exists outside the caller's hands:
// only its SHA-256 hash is stored, so a lost key is replaced, never recovered.
app.post('/api/apikeys', (req, res) => {
  const { label, scope } = req.body || {};
  if (typeof label !== 'string' || !label.trim()) {
    return res.status(400).json({ success: false, error: 'Give the key a label.' });
  }
  if (!API_SCOPE_VALUES.includes(scope)) {
    return res.status(400).json({ success: false, error: `Scope must be one of ${API_SCOPE_VALUES.join(', ')}.` });
  }
  const created = apiKeyStore.create({ label, scope });
  logEvent('API', 'Key created', `${created.key.label} (${scope})`);
  res.status(201).json({ success: true, ...created });
});

app.patch('/api/apikeys/:id', (req, res) => {
  const body = req.body;
  if (!isPlainObject(body)) {
    return res.status(400).json({ success: false, error: 'Changes must be an object' });
  }
  if (body.scope !== undefined && !API_SCOPE_VALUES.includes(body.scope)) {
    return res.status(400).json({ success: false, error: `Scope must be one of ${API_SCOPE_VALUES.join(', ')}.` });
  }
  const updated = apiKeyStore.update(req.params.id, body);
  if (!updated) return res.status(404).json({ success: false, error: 'No key with that id' });
  logEvent('API', body.enabled === false ? 'Key turned off' : body.enabled === true ? 'Key turned on' : 'Key updated', updated.label);
  res.json({ success: true, key: updated });
});

app.delete('/api/apikeys/:id', (req, res) => {
  const gone = apiKeyStore.remove(req.params.id);
  if (!gone) return res.status(404).json({ success: false, error: 'No key with that id' });
  logEvent('API', 'Key revoked', gone.label);
  res.json({ success: true, keys: apiKeyStore.list() });
});

app.get('/api/draft', (req, res) => {
  res.json(readJSON(DRAFT_FILE, defaultDraft));
});

app.put('/api/draft', (req, res) => {
  if (!isPlainObject(req.body)) {
    return res.status(400).json({ success: false, error: 'Draft must be an object' });
  }
  // A stale tab from before the person-key rename may still send old keys
  const newData = migrateInvoiceKeys(req.body);
  writeJSON(DRAFT_FILE, newData);
  // ?from= names the page that saved (generator or a flatmate page), so
  // the log says who was editing; different pages coalesce separately.
  logEvent('Bill Splitter', 'Draft updated', pageDisplayName(req.query.from) || undefined, true);
  res.json({ success: true, draft: newData });
});

// Merge a partial update into the draft: only the keys sent are replaced.
// The read+merge+write is synchronous, so concurrent editors touching
// different parts (generator page vs a flatmate page) can't clobber each
// other's keys the way a full PUT can.
app.patch('/api/draft', (req, res) => {
  if (!isPlainObject(req.body)) {
    return res.status(400).json({ success: false, error: 'Changes must be an object' });
  }
  const changes = migrateInvoiceKeys(req.body);
  const merged = { ...readJSON(DRAFT_FILE, defaultDraft), ...changes };
  writeJSON(DRAFT_FILE, merged);
  logEvent('Bill Splitter', 'Draft updated', pageDisplayName(req.query.from) || undefined, true);
  res.json({ success: true, draft: merged });
});

app.post('/api/draft/reset', (req, res) => {
  writeJSON(DRAFT_FILE, defaultDraft);
  logEvent('Bill Splitter', 'Draft reset');
  res.json({ success: true, draft: defaultDraft });
});

app.get('/api/history', (req, res) => {
  res.json(readJSON(HISTORY_FILE, []));
});

app.post('/api/history', (req, res) => {
  const invoice = migrateInvoiceKeys(req.body);
  if (!isPlainObject(invoice) || typeof invoice.id !== 'string' || !invoice.id) {
    return res.status(400).json({ success: false, error: 'Invoice must be an object with an id' });
  }
  const history = readJSON(HISTORY_FILE, []);
  // Replace rather than duplicate if the same invoice is submitted twice
  // (e.g. a retried request after a network hiccup). Sorted by timestamp so
  // an updated old invoice keeps its chronological place instead of jumping
  // to the top of the history.
  const replacing = history.some((inv) => inv.id === invoice.id);
  const updated = [invoice, ...history.filter((inv) => inv.id !== invoice.id)]
    .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  writeJSON(HISTORY_FILE, updated);
  logEvent('Bill Splitter', replacing ? 'Invoice updated in history' : 'Invoice saved to history', invoice.period, true);
  res.json({ success: true, history: updated });
});

// Bulk import (from a CSV export): upserts by id — imported invoices replace
// existing ones with the same id, everything else is kept.
app.post('/api/history/import', (req, res) => {
  const { invoices } = req.body || {};
  if (!Array.isArray(invoices)) {
    return res.status(400).json({ success: false, error: 'Body must contain an invoices array' });
  }
  const valid = invoices
    .filter((inv) => isPlainObject(inv) && typeof inv.id === 'string' && inv.id)
    .map(migrateInvoiceKeys);
  const byId = new Map(readJSON(HISTORY_FILE, []).map((inv) => [inv.id, inv]));
  valid.forEach((inv) => byId.set(inv.id, inv));
  const updated = [...byId.values()].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  writeJSON(HISTORY_FILE, updated);
  logEvent('Bill Splitter', 'History imported from CSV', `${valid.length} invoice${valid.length === 1 ? '' : 's'}`);
  res.json({ success: true, history: updated, imported: valid.length });
});

app.delete('/api/history/:id', (req, res) => {
  const history = readJSON(HISTORY_FILE, []);
  const gone = history.find((inv) => inv.id === req.params.id);
  const updated = history.filter(inv => inv.id !== req.params.id);
  writeJSON(HISTORY_FILE, updated);
  logEvent('Bill Splitter', 'Invoice deleted from history', gone?.period);
  res.json({ success: true, history: updated });
});

// ---- Shared bank accounts (managed by the Settings app, read by every
// bank-details picker). The file keeps the payments name from the app
// that introduced it; whole-document GET/PUT. ----
const PAYMENTS_FILE = path.join(__dirname, 'payments.json');

const defaultPayments = {
  accounts: [] // [{ id, label, name, bankName, sortCode, accountNumber }]
};

app.get('/api/payments', (req, res) => {
  res.json(readJSON(PAYMENTS_FILE, defaultPayments));
});

app.put('/api/payments', (req, res) => {
  const payments = req.body;
  if (!isPlainObject(payments)) {
    return res.status(400).json({ success: false, error: 'Payments data must be an object' });
  }
  writeJSON(PAYMENTS_FILE, payments);
  logEvent('Settings', 'Bank accounts updated', undefined, true);
  res.json({ success: true, payments });
});

// ---- Panel settings (managed by the Settings app): the display currency
// and the custom hub — its name plus the pages ticked onto it, which are
// exactly the pages that open without the password. Whole-document
// GET/PUT; the client normalizes missing keys and migrates docs from the
// earlier per-page-locks shape. ----
const SETTINGS_FILE = path.join(__dirname, 'settings.json');

const defaultSettings = {
  currency: 'GBP',
  names: { flatmate1: '', flatmate2: '' },
  hub: {
    name: '',
    tiles: { billsplitter: false, history: false, flatmate1: false, flatmate2: true, rent: false, invoices: false, settings: false }
  }
};

app.get('/api/settings', (req, res) => {
  res.json(readJSON(SETTINGS_FILE, defaultSettings));
});

app.put('/api/settings', (req, res) => {
  if (!isPlainObject(req.body)) {
    return res.status(400).json({ success: false, error: 'Settings data must be an object' });
  }
  const settings = migrateSettingsKeys(req.body);
  // Name what changed so the log line says more than "updated" — compare
  // section by section against the doc being replaced.
  const prev = readJSON(SETTINGS_FILE, defaultSettings);
  const diff = (a, b) => JSON.stringify(a) !== JSON.stringify(b);
  const changed = [
    diff(prev.currency, settings.currency) && 'currency',
    diff(prev.names, settings.names) && 'flatmate names',
    diff(prev.hub?.name, settings.hub?.name) && 'hub name',
    diff(prev.hub?.tiles, settings.hub?.tiles) && 'hub pages'
  ].filter(Boolean).join(', ');
  writeJSON(SETTINGS_FILE, settings);
  logEvent('Settings', 'Panel settings updated', changed || undefined, true);
  res.json({ success: true, settings });
});

// ---- Rent: the tenancy details, the payment schedule and the history of
// generated rent invoices. Single-editor, so whole-document GET/PUT. ----
const RENT_FILE = path.join(__dirname, 'rent.json');

const defaultRent = {
  lodger: '',
  deposit: '',
  startDate: '',
  endDate: '',
  blocks: 6,
  payments: [], // [{ id, paymentDate, periodFrom, periodTo, amount, dueDate, paid, include }]
  bankDetails: {
    // Rent's own account details, independent of the other apps'
    name: 'Your Name',
    bankName: 'Your Bank',
    sortCode: '00-00-00',
    accountNumber: '00000000'
  },
  history: [] // [{ id, title, period, items, deposit, lodger, bankDetails, total, generatedAt, paidDate }]
};

app.get('/api/rent', (req, res) => {
  res.json(readJSON(RENT_FILE, defaultRent));
});

app.put('/api/rent', (req, res) => {
  const rent = req.body;
  if (!isPlainObject(rent)) {
    return res.status(400).json({ success: false, error: 'Rent data must be an object' });
  }
  writeJSON(RENT_FILE, rent);
  logEvent('Rent', 'Rent data updated', undefined, true);
  res.json({ success: true, rent });
});

// ---- Custom invoice generator: one document holding the one-off invoice
// being built (title + due date + line items + its own bank details).
// Download-only by design — no history. Small and single-editor, so
// whole-document GET/PUT is enough.
const INVOICES_FILE = path.join(__dirname, 'invoices.json');

const defaultInvoicesDoc = {
  title: '',
  dueDate: '',
  items: [], // [{ id, thing, units, amount }] — amount is the line's TOTAL
  bankDetails: {
    // The generator's own account details, independent of Bill Splitter's
    name: 'Your Name',
    bankName: 'Your Bank',
    sortCode: '00-00-00',
    accountNumber: '00000000'
  }
};

app.get('/api/invoices', (req, res) => {
  res.json(readJSON(INVOICES_FILE, defaultInvoicesDoc));
});

app.put('/api/invoices', (req, res) => {
  const docBody = req.body;
  if (!isPlainObject(docBody)) {
    return res.status(400).json({ success: false, error: 'Invoices data must be an object' });
  }
  writeJSON(INVOICES_FILE, docBody);
  logEvent('Invoice generator', 'Draft updated', undefined, true);
  res.json({ success: true, doc: docBody });
});

// ---- USB backups (see backup.js) ----
// Panel-level: one backup covers every app's data plus the password and
// backup settings. Lives at the bare /api/backup/* (the old
// /api/billsplitter/backup/* path still reaches it via the prefix strip).
// One-shot migration at boot: data files written before the person-key
// rename (draft, saved invoices, settings names) convert to the
// flatmate1/flatmate2 schema the first time the new server starts — and
// again any time an old-shaped file lands here by hand.
(function migrateDataFilesAtBoot() {
  const draft = readJSON(DRAFT_FILE, null);
  const migratedDraft = migrateInvoiceKeys(draft);
  if (migratedDraft !== draft) writeJSON(DRAFT_FILE, migratedDraft);
  const history = readJSON(HISTORY_FILE, null);
  const migratedHistory = migrateHistoryKeys(history);
  if (migratedHistory !== history) writeJSON(HISTORY_FILE, migratedHistory);
  const settings = readJSON(SETTINGS_FILE, null);
  const migratedSettings = migrateSettingsKeys(settings);
  if (migratedSettings !== settings) writeJSON(SETTINGS_FILE, migratedSettings);
})();

const backup = createBackupManager(__dirname, logEvent);

app.get('/api/backup/status', (req, res) => {
  try {
    res.json(backup.status());
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/backup/devices', (req, res) => {
  try {
    res.json({ devices: backup.listUsbCandidates() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Select + mount a USB partition as the backup target (which turns
// automatic backups on). Only paths lsblk reports as removable/USB are
// accepted; a previously selected different stick is unmounted.
app.post('/api/backup/mount', (req, res) => {
  const { path: devPath } = req.body || {};
  try {
    const result = backup.selectDevice(devPath);
    logEvent('Backup', 'Drive selected', result.device?.label);
    res.json({ success: true, ...result });
  } catch (err) {
    const status = err.message === 'Not a removable USB partition' ? 400 : 500;
    res.status(status).json({ success: false, error: err.message });
  }
});

app.put('/api/backup/config', (req, res) => {
  const body = req.body;
  if (!isPlainObject(body)) {
    return res.status(400).json({ success: false, error: 'Config must be an object' });
  }
  const cfg = backup.readConfig();
  const updated = {
    ...cfg,
    // device is only ever SET via /api/backup/mount; an explicit null here
    // clears it, which switches automatic backups off
    device: body.device === null ? null : cfg.device,
    frequency: ['daily', 'weekly', 'monthly'].includes(body.frequency) ? body.frequency : cfg.frequency,
    dayOfWeek: Number.isInteger(body.dayOfWeek) && body.dayOfWeek >= 0 && body.dayOfWeek <= 6 ? body.dayOfWeek : cfg.dayOfWeek,
    dayOfMonth: Number.isInteger(body.dayOfMonth) && body.dayOfMonth >= 1 && body.dayOfMonth <= 28 ? body.dayOfMonth : cfg.dayOfMonth,
    time: /^\d{1,2}:\d{2}$/.test(body.time || '') ? body.time : cfg.time,
    keep: Number.isInteger(body.keep) && body.keep >= 2 && body.keep <= 12 ? body.keep : cfg.keep
  };
  backup.writeConfig(updated);
  logEvent('Backup', body.device === null ? 'Automatic backups turned off' : 'Backup settings changed', undefined, true);
  res.json({ success: true, config: updated });
});

app.post('/api/backup/run', (req, res) => {
  // Always 200: the success flag carries the outcome so the card can show
  // "drive not plugged in" instead of a generic HTTP failure.
  const result = backup.performBackup();
  logEvent('Backup', result.success ? 'Manual backup completed' : 'Manual backup failed', result.success ? undefined : result.error);
  res.json(result);
});

app.post('/api/backup/restore', (req, res) => {
  const { name } = req.body || {};
  try {
    const result = backup.restoreBackup(name);
    logEvent('Backup', 'Backup restored', name);
    res.json(result);
  } catch (err) {
    logEvent('Backup', 'Restore failed', err.message);
    res.json({ success: false, error: err.message });
  }
});

app.post('/api/backup/eject', (req, res) => {
  try {
    const result = backup.ejectDevice();
    logEvent('Backup', 'Drive ejected');
    res.json(result);
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

app.delete('/api/backup/:name', (req, res) => {
  try {
    const result = backup.deleteBackup(req.params.name);
    logEvent('Backup', 'Backup deleted from the stick', req.params.name);
    res.json(result);
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// Scheduler heartbeat — fires the backup when its scheduled time passes.
setInterval(() => backup.checkSchedule(), 60 * 1000);

// ---- Scheduled reboots (panel-level, like backups) ----
// Weekly by default at 06:30 Sunday — half an hour after the default
// backup slot, so the stick is fresh before the Pi goes down.
const REBOOT_FILE = path.join(__dirname, 'reboot-config.json');
const REBOOT_RETRY_MS = 30 * 60 * 1000;

const DEFAULT_REBOOT = {
  enabled: true,
  frequency: 'weekly', // 'daily' | 'weekly' | 'monthly'
  dayOfWeek: 0, // Sunday
  dayOfMonth: 1,
  time: '06:30',
  lastReboot: 0,
  lastAttempt: 0,
  lastResult: ''
};

function readRebootConfig() {
  const existing = readJSON(REBOOT_FILE, null);
  if (existing) return { ...DEFAULT_REBOOT, ...existing };
  // First run: count the schedule from now, so enabling by default can't
  // fire a reboot for an occurrence that predates the feature.
  const cfg = { ...DEFAULT_REBOOT, lastReboot: Date.now() };
  writeJSON(REBOOT_FILE, cfg);
  return cfg;
}

// Before any reboot, scheduled actions get dealt with first — and backups
// take priority: if the backup schedule has a due, un-run backup and a
// configured drive, it runs before the Pi goes down. The config is written
// BEFORE the reboot command so the post-boot state can't re-trigger it.
function performReboot(trigger) {
  const cfg = readRebootConfig();
  cfg.lastAttempt = Date.now();
  let note = '';
  const backupCfg = backup.readConfig();
  if (backupCfg.device && backupCfg.lastSuccess < backup.lastScheduledOccurrence(backupCfg).getTime()) {
    const result = backup.performBackup();
    note = result.success
      ? ' — ran the due backup first'
      : ` — due backup failed first (${result.error})`;
  }
  cfg.lastReboot = Date.now();
  cfg.lastResult = `${trigger} reboot on ${new Date().toLocaleString('en-GB')}${note}`;
  writeJSON(REBOOT_FILE, cfg);
  logEvent('Reboots', `${trigger} reboot`, note ? note.replace(/^ — /, '') : undefined);
  // Let the HTTP response land before the network goes away.
  setTimeout(() => {
    execFile('sudo', ['systemctl', 'reboot'], (err) => {
      if (err) console.error('Reboot command failed:', err);
    });
  }, 1500);
  return { success: true, message: `Rebooting${note}.` };
}

// Reuses the backup manager's schedule maths (it only reads frequency,
// day and time from the config it's given).
function checkRebootSchedule() {
  const cfg = readRebootConfig();
  if (!cfg.enabled) return;
  if (cfg.lastReboot >= backup.lastScheduledOccurrence(cfg).getTime()) return;
  // Never reboot within 10 minutes of boot — guards against clock
  // catch-up right after startup looking like a missed occurrence.
  if (os.uptime() < 600) return;
  if (Date.now() - cfg.lastAttempt < REBOOT_RETRY_MS) return;
  console.log('Scheduled reboot due — triggering');
  performReboot('Scheduled');
}
setInterval(checkRebootSchedule, 60 * 1000);

app.get('/api/reboot/status', (req, res) => {
  res.json({ config: readRebootConfig(), uptimeSec: Math.round(os.uptime()) });
});

app.put('/api/reboot/config', (req, res) => {
  const body = req.body;
  if (!isPlainObject(body)) {
    return res.status(400).json({ success: false, error: 'Config must be an object' });
  }
  const cfg = readRebootConfig();
  const updated = {
    ...cfg,
    enabled: typeof body.enabled === 'boolean' ? body.enabled : cfg.enabled,
    frequency: ['daily', 'weekly', 'monthly'].includes(body.frequency) ? body.frequency : cfg.frequency,
    dayOfWeek: Number.isInteger(body.dayOfWeek) && body.dayOfWeek >= 0 && body.dayOfWeek <= 6 ? body.dayOfWeek : cfg.dayOfWeek,
    dayOfMonth: Number.isInteger(body.dayOfMonth) && body.dayOfMonth >= 1 && body.dayOfMonth <= 28 ? body.dayOfMonth : cfg.dayOfMonth,
    time: /^\d{1,2}:\d{2}$/.test(body.time || '') ? body.time : cfg.time
  };
  writeJSON(REBOOT_FILE, updated);
  logEvent('Reboots', 'Reboot schedule changed', undefined, true);
  res.json({ success: true, config: updated });
});

app.post('/api/reboot/now', (req, res) => {
  res.json(performReboot('Manual'));
});

// ---- Server status: host stats for the Pi this panel runs on ----

function readSysFile(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
}

// First line of /proc/stat: cumulative jiffies since boot. Usage is the busy
// share between two samples, so the previous sample is kept between requests
// — each poll reports the usage since the one before it.
function readCpuTimes() {
  const line = readSysFile('/proc/stat')?.split('\n')[0];
  if (!line) return null;
  const t = line.trim().split(/\s+/).slice(1, 9).map(Number);
  if (t.length < 5 || !t.every(Number.isFinite)) return null;
  const idle = t[3] + t[4]; // idle + iowait
  return { idle, total: t.reduce((a, b) => a + b, 0) };
}

let lastCpuTimes = readCpuTimes();

function readTempC() {
  const raw = readSysFile('/sys/class/thermal/thermal_zone0/temp');
  return raw ? Math.round(Number(raw) / 100) / 10 : null;
}

// Temperature history for the status page graph: sampled once a minute,
// kept for four hours, and persisted to a git-ignored file so the service
// restart that comes with every deploy doesn't blank the graph.
const TEMP_HISTORY_FILE = path.join(__dirname, 'temp-history.json');
const TEMP_WINDOW_MS = 4 * 60 * 60 * 1000;

let tempHistory = readJSON(TEMP_HISTORY_FILE, []).filter(
  (p) => p && Number.isFinite(p.t) && Number.isFinite(p.c) && Date.now() - p.t <= TEMP_WINDOW_MS
);

function sampleTemp() {
  const c = readTempC();
  if (c == null) return;
  const now = Date.now();
  tempHistory = [...tempHistory.filter((p) => now - p.t <= TEMP_WINDOW_MS), { t: now, c }];
  writeJSON(TEMP_HISTORY_FILE, tempHistory);
}
sampleTemp();
setInterval(sampleTemp, 60 * 1000);

function cpuUsagePercent() {
  const now = readCpuTimes();
  if (!now) return null;
  const prev = lastCpuTimes;
  lastCpuTimes = now;
  if (!prev || now.total <= prev.total) return null;
  const busy = (now.total - prev.total) - (now.idle - prev.idle);
  return Math.min(100, Math.max(0, Math.round((busy / (now.total - prev.total)) * 100)));
}

function memInfo() {
  const text = readSysFile('/proc/meminfo');
  if (!text) return null;
  const kb = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^(\w+):\s+(\d+)/);
    if (m) kb[m[1]] = Number(m[2]) * 1024;
  }
  const total = kb.MemTotal || 0;
  return {
    total,
    used: total - (kb.MemAvailable ?? kb.MemFree ?? 0),
    swapTotal: kb.SwapTotal || 0,
    swapUsed: (kb.SwapTotal || 0) - (kb.SwapFree || 0)
  };
}

function diskInfo() {
  try {
    const s = fs.statfsSync(__dirname);
    const total = s.blocks * s.bsize;
    const avail = s.bavail * s.bsize; // what non-root users can still write
    const used = total - s.bfree * s.bsize;
    return {
      total,
      used,
      avail,
      // df-style percentage: the root-reserved blocks don't count as free
      percent: used + avail > 0 ? Math.round((used / (used + avail)) * 100) : null
    };
  } catch {
    return null;
  }
}

// Firmware throttling flags (undervoltage, thermal throttling). vcgencmd is
// Pi-specific, so any failure just reports null and the page omits the line.
// Spawning a process per 3-second poll adds up on a Pi, so the result is
// cached briefly — the flags change rarely and 15s staleness is fine.
const THROTTLE_CACHE_MS = 15 * 1000;
let throttledCache = { value: null, at: 0 };

function readThrottled() {
  if (Date.now() - throttledCache.at < THROTTLE_CACHE_MS) {
    return Promise.resolve(throttledCache.value);
  }
  return new Promise((resolve) => {
    execFile('vcgencmd', ['get_throttled'], { timeout: 1500 }, (err, stdout) => {
      const m = !err && String(stdout).match(/=0x([0-9a-f]+)/i);
      const value = m
        ? {
            undervoltageNow: Boolean(parseInt(m[1], 16) & 0x1),
            throttledNow: Boolean(parseInt(m[1], 16) & 0x4),
            undervoltageEver: Boolean(parseInt(m[1], 16) & 0x10000),
            throttledEver: Boolean(parseInt(m[1], 16) & 0x40000)
          }
        : null;
      throttledCache = { value, at: Date.now() };
      resolve(value);
    });
  });
}

// Core count never changes at runtime — read it once instead of allocating
// the whole os.cpus() array on every poll.
const CPU_CORES = os.cpus().length;

// LAN addresses for the System card. The .local name relies on mDNS support
// in the visiting device, so the page also shows the raw IPs — the fallback
// that works from anything (notably Android browsers, which often can't
// resolve .local names).
function lanAddresses() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal) {
        out.push({ if: name, ip: a.address });
      }
    }
  }
  return out;
}

// Polled every few seconds by the dashboard's Server Status page. Lives at
// /api/system/* — panel-level, not part of any app's namespace. The 4-hour
// temperature history is deliberately NOT in here: it only gains a point a
// minute, so the page fetches /api/system/temp-history on its own slower
// cadence instead of shipping ~240 points with every fast poll.
async function buildSystemStats() {
  const freqRaw = readSysFile('/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq');
  return {
    hostname: os.hostname(),
    addresses: lanAddresses(),
    // device-tree strings are NUL-terminated; strip that before serving
    model: readSysFile('/proc/device-tree/model')?.replaceAll('\0', '') || null,
    kernel: os.release(),
    arch: os.arch(),
    node: process.version,
    uptimeSec: Math.round(os.uptime()),
    tempC: readTempC(),
    cpu: {
      percent: cpuUsagePercent(),
      cores: CPU_CORES,
      load: os.loadavg().map((n) => Math.round(n * 100) / 100),
      mhz: freqRaw ? Math.round(Number(freqRaw) / 1000) : null
    },
    memory: memInfo(),
    disk: diskInfo(),
    throttled: await readThrottled()
  };
}

app.get('/api/system/stats', async (req, res) => {
  res.json(await buildSystemStats());
});

app.get('/api/system/temp-history', (req, res) => {
  res.json({ history: tempHistory });
});

// ---- The public API (/api/v1, see api-router.js) ----
// Everything above is the panel talking to itself on the same origin. This
// is the door other apps come through: one versioned surface over every
// app's data, authenticated per request with a key from Settings → API.
// Mounted last so it can 404 in its own JSON envelope instead of falling
// through to the React app's index.html.
app.use('/api/v1', createApiRouter({
  store: apiKeyStore,
  readJSON,
  writeJSON,
  logEvent,
  files: {
    draft: DRAFT_FILE,
    history: HISTORY_FILE,
    rent: RENT_FILE,
    invoices: INVOICES_FILE,
    payments: PAYMENTS_FILE,
    settings: SETTINGS_FILE,
    logs: LOGS_FILE
  },
  defaults: {
    draft: defaultDraft,
    rent: defaultRent,
    invoices: defaultInvoicesDoc,
    payments: defaultPayments,
    settings: defaultSettings
  },
  readLogs,
  pruneEvents,
  backup,
  readRebootConfig,
  performReboot,
  buildSystemStats,
  getTempHistory: () => tempHistory,
  flatmateNamesFromSettings
}));

// Serve the built React app. Vite fingerprints everything under /assets, so
// those files can be cached forever; everything else revalidates.
app.use('/assets', express.static(path.join(DIST_DIR, 'assets'), {
  immutable: true,
  maxAge: '1y'
}));
app.use(express.static(DIST_DIR, {
  setHeaders(res) {
    res.setHeader('Cache-Control', 'no-cache');
  }
}));

// Fallback route for React Router
app.use((req, res) => {
  if (fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    res.setHeader('Cache-Control', 'no-cache');
    // root + relative name (rather than one absolute path) so send() doesn't
    // 404 when the app is installed under a dot-directory.
    res.sendFile('index.html', { root: DIST_DIR });
  } else {
    res.status(404).send('Frontend not built. Run "npm run build" first.');
  }
});

// Malformed JSON bodies and other request errors get a JSON 400 instead of
// Express's default HTML error page.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error('Unhandled request error:', err);
  res.status(status).json({ success: false, error: status >= 500 ? 'Internal server error' : 'Bad request' });
});

const PORT = process.env.PORT || 80;
// Dual-stack listen: Avahi advertises the Pi's IPv6 addresses alongside IPv4,
// so a client that picks the AAAA record must find the server there too. '::'
// accepts both families; a kernel with IPv6 disabled falls back to IPv4-only.
app.listen(PORT, '::', () => {
  console.log(`Server listening on port ${PORT} (http://flatbrain.local)`);
}).on('error', (err) => {
  if (err.code !== 'EAFNOSUPPORT' && err.code !== 'EADDRNOTAVAIL') throw err;
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on port ${PORT}, IPv4 only (http://flatbrain.local)`);
  });
});
