import crypto from 'crypto';

// API keys for FlatBrain's public API (/api/v1), managed from Settings →
// API. Keys live in api-keys.json next to the other data files: git-ignored,
// written tmp+rename by the caller's writeJSON, backed up and restored with
// the rest of the panel's data.
//
// Only a SHA-256 hash of each token is stored, plus a short prefix so the
// Settings card can show which key is which. The full token is returned once,
// at creation, and never recoverable afterwards — same deal as every other
// API key you have ever been issued.

const TOKEN_BYTES = 24;
const TOKEN_PREFIX = 'fb_';
const PREFIX_SHOWN = 10; // characters of the token kept for display
const RATE_LIMIT_PER_MIN = 240;

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function normalizeKey(k) {
  return {
    id: typeof k?.id === 'string' ? k.id : crypto.randomUUID(),
    label: typeof k?.label === 'string' ? k.label : '',
    scope: ['read', 'write', 'admin'].includes(k?.scope) ? k.scope : 'read',
    prefix: typeof k?.prefix === 'string' ? k.prefix : '',
    hash: typeof k?.hash === 'string' ? k.hash : '',
    createdAt: Number.isFinite(k?.createdAt) ? k.createdAt : Date.now(),
    lastUsedAt: Number.isFinite(k?.lastUsedAt) ? k.lastUsedAt : 0,
    requests: Number.isFinite(k?.requests) ? k.requests : 0,
    enabled: k?.enabled !== false
  };
}

// The shape handed to the client — never the hash.
export function publicKey(k) {
  return {
    id: k.id,
    label: k.label,
    scope: k.scope,
    prefix: k.prefix,
    createdAt: k.createdAt,
    lastUsedAt: k.lastUsedAt,
    requests: k.requests,
    enabled: k.enabled
  };
}

export function createApiKeyStore({ file, readJSON, writeJSON }) {
  // Usage counters are written back lazily: a key's lastUsedAt/requests
  // change on every call, and a Pi's SD card does not need a write per
  // request. Dirty counters flush on a timer and whenever the list is read.
  const pending = new Map(); // id -> { lastUsedAt, requests }
  const windows = new Map(); // id -> { minute, count }

  function readAll() {
    const doc = readJSON(file, null);
    const keys = Array.isArray(doc?.keys) ? doc.keys : [];
    return keys.map(normalizeKey);
  }

  function writeAll(keys) {
    writeJSON(file, { keys });
  }

  function flush() {
    if (pending.size === 0) return;
    const keys = readAll();
    let touched = false;
    for (const k of keys) {
      const p = pending.get(k.id);
      if (!p) continue;
      k.lastUsedAt = p.lastUsedAt;
      k.requests = p.requests;
      touched = true;
    }
    pending.clear();
    if (touched) writeAll(keys);
  }

  function list() {
    flush();
    return readAll().map(publicKey);
  }

  function create({ label, scope }) {
    const token = TOKEN_PREFIX + crypto.randomBytes(TOKEN_BYTES).toString('hex');
    const key = normalizeKey({
      id: crypto.randomUUID(),
      label: String(label || '').trim().slice(0, 60),
      scope,
      prefix: token.slice(0, PREFIX_SHOWN),
      hash: sha256(token),
      createdAt: Date.now()
    });
    flush();
    writeAll([...readAll(), key]);
    return { token, key: publicKey(key) };
  }

  function update(id, changes) {
    flush();
    const keys = readAll();
    const target = keys.find((k) => k.id === id);
    if (!target) return null;
    if (typeof changes?.label === 'string') target.label = changes.label.trim().slice(0, 60);
    if (['read', 'write', 'admin'].includes(changes?.scope)) target.scope = changes.scope;
    if (typeof changes?.enabled === 'boolean') target.enabled = changes.enabled;
    writeAll(keys);
    return publicKey(target);
  }

  function remove(id) {
    flush();
    const keys = readAll();
    const gone = keys.find((k) => k.id === id);
    if (!gone) return null;
    writeAll(keys.filter((k) => k.id !== id));
    pending.delete(id);
    windows.delete(id);
    return publicKey(gone);
  }

  // Constant-time-ish lookup: the token is hashed once and compared against
  // every stored hash with timingSafeEqual, so a wrong key can't be narrowed
  // down by how long the comparison took.
  function verify(token) {
    if (typeof token !== 'string' || !token) return null;
    const hash = Buffer.from(sha256(token), 'hex');
    const match = readAll().find((k) => {
      if (!k.hash || k.hash.length !== 64) return false;
      try {
        return crypto.timingSafeEqual(hash, Buffer.from(k.hash, 'hex'));
      } catch {
        return false;
      }
    });
    if (!match) return null;
    if (!match.enabled) return { key: match, disabled: true };
    return { key: match };
  }

  // Fixed one-minute window per key. Two flatmates' scripts polling every few
  // seconds never come close; a runaway loop gets a 429 instead of pinning
  // the Pi's only four cores.
  function rateLimit(id) {
    const minute = Math.floor(Date.now() / 60000);
    const w = windows.get(id);
    if (!w || w.minute !== minute) {
      windows.set(id, { minute, count: 1 });
      return { ok: true, remaining: RATE_LIMIT_PER_MIN - 1 };
    }
    w.count += 1;
    if (w.count > RATE_LIMIT_PER_MIN) return { ok: false, remaining: 0 };
    return { ok: true, remaining: RATE_LIMIT_PER_MIN - w.count };
  }

  function noteUse(key) {
    const prev = pending.get(key.id);
    pending.set(key.id, {
      lastUsedAt: Date.now(),
      requests: (prev ? prev.requests : key.requests) + 1
    });
  }

  const flushTimer = setInterval(flush, 60 * 1000);
  if (typeof flushTimer.unref === 'function') flushTimer.unref();

  return { list, create, update, remove, verify, rateLimit, noteUse, flush, limitPerMinute: RATE_LIMIT_PER_MIN };
}
