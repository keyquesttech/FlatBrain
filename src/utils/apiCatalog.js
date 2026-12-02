// The public API's endpoint catalogue — one source of truth shared by the
// server (which serves it as the discovery document at GET /api/v1) and the
// Settings API view (which renders it as the reference). Extensioned
// imports so Node can import this file directly.
//
// scope is the minimum a key needs: read < write < admin.

export const API_BASE = '/api/v1';
export const API_VERSION = 1;

export const API_GROUPS = [
  {
    app: 'Discovery',
    desc: 'Reachability and what a key can do — the first two need no key at all.',
    endpoints: [
      { method: 'GET', path: '/', scope: null, desc: 'This catalogue, as JSON' },
      { method: 'GET', path: '/health', scope: null, desc: 'Liveness, version and uptime' },
      { method: 'GET', path: '/whoami', scope: 'read', desc: 'The calling key: label, scope, usage' },
      { method: 'GET', path: '/overview', scope: 'read', desc: 'The whole flat at a glance — names, currency, bills, rent, Pi health' }
    ]
  },
  {
    app: 'Bill Splitter',
    desc: 'The live draft, the settlement maths and the saved invoice history.',
    endpoints: [
      { method: 'GET', path: '/billsplitter/draft', scope: 'read', desc: 'The draft being edited' },
      { method: 'PUT', path: '/billsplitter/draft', scope: 'write', desc: 'Replace the whole draft' },
      { method: 'PATCH', path: '/billsplitter/draft', scope: 'write', desc: 'Merge only the keys you send' },
      { method: 'POST', path: '/billsplitter/draft/reset', scope: 'write', desc: 'Back to an empty draft' },
      { method: 'GET', path: '/billsplitter/draft/calculation', scope: 'read', desc: 'Run the settlement engine over the draft' },
      { method: 'POST', path: '/billsplitter/calculate', scope: 'read', desc: 'Settle a draft you post, saving nothing' },
      { method: 'GET', path: '/billsplitter/history', scope: 'read', desc: 'Saved invoices, newest first (?limit=, ?paid=true|false)' },
      { method: 'GET', path: '/billsplitter/history/:id', scope: 'read', desc: 'One saved invoice, with its calculation' },
      { method: 'POST', path: '/billsplitter/history', scope: 'write', desc: 'Save or replace an invoice (upserts by id)' },
      { method: 'PATCH', path: '/billsplitter/history/:id', scope: 'write', desc: 'Change one invoice — paid dates, notes' },
      { method: 'DELETE', path: '/billsplitter/history/:id', scope: 'write', desc: 'Delete a saved invoice' },
      { method: 'GET', path: '/billsplitter/summary', scope: 'read', desc: 'Latest period, what is owed, what is still unpaid' }
    ]
  },
  {
    app: 'Rent',
    desc: 'Tenancy details, the payment schedule and the generated rent invoices.',
    endpoints: [
      { method: 'GET', path: '/rent', scope: 'read', desc: 'The whole rent document' },
      { method: 'PUT', path: '/rent', scope: 'write', desc: 'Replace the whole rent document' },
      { method: 'PATCH', path: '/rent', scope: 'write', desc: 'Merge only the keys you send' },
      { method: 'GET', path: '/rent/payments', scope: 'read', desc: 'The filed periods (?paid=true|false)' },
      { method: 'GET', path: '/rent/payments/:id', scope: 'read', desc: 'One period' },
      { method: 'POST', path: '/rent/payments', scope: 'write', desc: 'File a period (an id is generated)' },
      { method: 'PATCH', path: '/rent/payments/:id', scope: 'write', desc: 'Change one period — mark it paid, fix an amount' },
      { method: 'DELETE', path: '/rent/payments/:id', scope: 'write', desc: 'Delete one period' },
      { method: 'GET', path: '/rent/summary', scope: 'read', desc: 'Next period due, totals paid and outstanding' }
    ]
  },
  {
    app: 'Invoice generator',
    desc: 'The one-off invoice being built. Download-only in the panel, so there is no history.',
    endpoints: [
      { method: 'GET', path: '/invoices', scope: 'read', desc: 'The invoice document' },
      { method: 'PUT', path: '/invoices', scope: 'write', desc: 'Replace the invoice document' },
      { method: 'PATCH', path: '/invoices', scope: 'write', desc: 'Merge only the keys you send' },
      { method: 'GET', path: '/invoices/total', scope: 'read', desc: 'Line count and total of the current invoice' }
    ]
  },
  {
    app: 'Bank accounts',
    desc: 'The shared accounts every bank-details picker reads.',
    endpoints: [
      { method: 'GET', path: '/accounts', scope: 'read', desc: 'Every saved account' },
      { method: 'GET', path: '/accounts/:id', scope: 'read', desc: 'One account' },
      { method: 'POST', path: '/accounts', scope: 'write', desc: 'Add an account (an id is generated)' },
      { method: 'PUT', path: '/accounts/:id', scope: 'write', desc: 'Replace one account' },
      { method: 'DELETE', path: '/accounts/:id', scope: 'write', desc: 'Delete one account' }
    ]
  },
  {
    app: 'Settings',
    desc: 'Panel settings — flatmate names, display currency, the hub and its open pages.',
    endpoints: [
      { method: 'GET', path: '/settings', scope: 'read', desc: 'The settings document' },
      { method: 'PUT', path: '/settings', scope: 'admin', desc: 'Replace the settings document' },
      { method: 'PATCH', path: '/settings', scope: 'admin', desc: 'Merge only the keys you send' }
    ]
  },
  {
    app: 'Logs',
    desc: 'The server-written activity record.',
    endpoints: [
      { method: 'GET', path: '/logs', scope: 'read', desc: 'Events, newest first (?limit=, ?app=, ?since=)' },
      { method: 'POST', path: '/logs', scope: 'write', desc: 'Write your own event — { action, detail }' },
      { method: 'DELETE', path: '/logs', scope: 'admin', desc: 'Clear the log' }
    ]
  },
  {
    app: 'Server',
    desc: 'The Pi itself. The two POSTs act on the machine, so they want an admin key.',
    endpoints: [
      { method: 'GET', path: '/system/stats', scope: 'read', desc: 'CPU, memory, disk, temperature, addresses' },
      { method: 'GET', path: '/system/temp-history', scope: 'read', desc: 'The four-hour temperature window' },
      { method: 'GET', path: '/backup/status', scope: 'read', desc: 'USB backup target, schedule and the backups on the stick' },
      { method: 'POST', path: '/backup/run', scope: 'admin', desc: 'Back up every data file to the stick now' },
      { method: 'GET', path: '/reboot/status', scope: 'read', desc: 'Reboot schedule and uptime' },
      { method: 'POST', path: '/reboot/now', scope: 'admin', desc: 'Reboot the Pi (a due backup runs first)' }
    ]
  }
];

export const API_SCOPES = [
  { value: 'read', label: 'Read only', desc: 'Every GET — data, summaries and Pi stats. Changes nothing.' },
  { value: 'write', label: 'Read and write', desc: 'Reads, plus editing app data: drafts, invoices, rent, accounts.' },
  { value: 'admin', label: 'Full access', desc: 'Everything, including panel settings, backups and rebooting the Pi.' }
];

// read < write < admin. A key passes when its rank reaches the endpoint's.
export const SCOPE_RANK = { read: 1, write: 2, admin: 3 };

export function scopeAllows(keyScope, needed) {
  if (!needed) return true;
  return (SCOPE_RANK[keyScope] || 0) >= (SCOPE_RANK[needed] || 0);
}

export const API_ENDPOINT_COUNT = API_GROUPS.reduce((n, g) => n + g.endpoints.length, 0);
