import React, { useEffect, useRef, useState } from 'react';
import { BookOpen, Check, Copy, KeyRound, Plus, Power, Terminal, Trash2 } from 'lucide-react';
import CollapsibleCard from './CollapsibleCard';
import SelectMenu from './SelectMenu';
import { appAlert, appConfirm, appToast } from './Dialog';
import { createApiKey, deleteApiKey, getApiKeys, updateApiKey } from '../api';
import { API_BASE, API_GROUPS, API_SCOPES, API_VERSION } from '../utils/apiCatalog';

const SCOPE_OPTIONS = API_SCOPES.map((s) => ({ value: s.value, label: s.label }));
const SCOPE_LABEL = Object.fromEntries(API_SCOPES.map((s) => [s.value, s.label]));

const formatWhen = (t) =>
  t ? new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'never';

// Where callers reach the API from. Whatever host the panel was opened on
// works for anything else on the LAN, so the page shows the one in the
// address bar rather than guessing at flatbrain.local.
const apiBaseUrl = () => `${window.location.origin}${API_BASE}`;

// flatbrain.local is plain HTTP, which is not a secure context — so
// navigator.clipboard is often missing and the old execCommand path is the
// one that actually works on the phones this panel is used from.
async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall through to the textarea trick */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const done = document.execCommand('copy');
    document.body.removeChild(ta);
    return done;
  } catch {
    return false;
  }
}

// A monospace block with a copy button — the base URL, the token, the curl
// example. Confirms with a tick for a moment so a tap on a phone gives some
// feedback even when the clipboard write is silent.
function CopyBlock({ value, label, multiline = false }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async () => {
    const done = await copyText(value);
    if (!done) {
      appAlert('Copying failed — select the text and copy it by hand.', { title: 'Copy' });
      return;
    }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className={`api-copy-block${multiline ? ' is-multiline' : ''}`}>
      <code className="api-copy-text">{value}</code>
      <button
        type="button"
        className="btn btn-secondary btn-sm api-copy-btn"
        onClick={copy}
        aria-label={`Copy ${label}`}
      >
        {copied ? <Check size={15} /> : <Copy size={15} />} {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

// The API view of the Settings app: the keys that open FlatBrain's public
// API, and the reference for every endpoint behind them. The catalogue is
// the same module the server serves at GET /api/v1, so this page can never
// drift from what the API actually does.
export default function ApiSection() {
  const [keys, setKeys] = useState(null);
  const [limitPerMinute, setLimitPerMinute] = useState(240);
  const [label, setLabel] = useState('');
  const [scope, setScope] = useState('read');
  const [creating, setCreating] = useState(false);
  const [fresh, setFresh] = useState(null); // the token, shown once
  const [loadError, setLoadError] = useState(false);

  const refresh = () =>
    getApiKeys()
      .then((res) => {
        setKeys(Array.isArray(res.keys) ? res.keys : []);
        if (Number.isFinite(res.limitPerMinute)) setLimitPerMinute(res.limitPerMinute);
        setLoadError(false);
      })
      .catch(() => setLoadError(true));

  useEffect(() => {
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const create = async () => {
    if (creating) return;
    if (!label.trim()) {
      appAlert('Give the key a label so you can tell it apart later — "Home Assistant", say.', { title: 'New key' });
      return;
    }
    setCreating(true);
    try {
      const res = await createApiKey(label.trim(), scope);
      if (!res.success) {
        appAlert(res.error || 'The key could not be created.', { title: 'New key' });
        return;
      }
      setFresh({ token: res.token, label: res.key.label, scope: res.key.scope });
      setLabel('');
      await refresh();
      appToast('Key created — copy it now.');
    } catch {
      appAlert('The key could not be created — check the server.', { title: 'New key' });
    } finally {
      setCreating(false);
    }
  };

  const toggle = async (k) => {
    try {
      await updateApiKey(k.id, { enabled: !k.enabled });
      refresh();
      appToast(k.enabled ? 'Key turned off.' : 'Key turned on.');
    } catch {
      appToast('That did not save — check the server.');
    }
  };

  const changeScope = async (k, next) => {
    try {
      await updateApiKey(k.id, { scope: next });
      refresh();
    } catch {
      appToast('That did not save — check the server.');
    }
  };

  const revoke = async (k) => {
    if (!await appConfirm(`Revoke "${k.label || k.prefix}"? Anything using it stops working straight away.`, { title: 'Revoke key', okLabel: 'Revoke', danger: true })) return;
    try {
      await deleteApiKey(k.id);
      if (fresh && fresh.token.startsWith(k.prefix)) setFresh(null);
      refresh();
      appToast('Key revoked.');
    } catch {
      appToast('The key could not be revoked — check the server.');
    }
  };

  if (!keys && !loadError) return <div className="page-loading">Loading…</div>;

  const base = apiBaseUrl();
  const curl = `curl -H "Authorization: Bearer YOUR_KEY" ${base}/overview`;

  return (
    <div className="form-card-stack">
      <CollapsibleCard
        title={<span className="stat-title"><KeyRound size={15} /> API keys</span>}
        storageKey="api-keys"
        actions={(
          <button className="btn btn-primary btn-sm" onClick={create} disabled={creating}>
            <Plus size={16} /> {creating ? 'Creating…' : 'Create key'}
          </button>
        )}
      >
        <p className="section-desc">
          Every call to the API carries a key — name it after whatever will use it, and give it only the reach that thing needs.
        </p>
        <div className="rent-fields">
          <label className="fld rent-fld-wide">
            <span className="fld-label">Label</span>
            <input
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') create(); }}
              placeholder="e.g. Home Assistant, phone shortcut"
              maxLength={60}
            />
          </label>
          <label className="fld rent-fld-wide">
            <span className="fld-label">Access</span>
            <SelectMenu value={scope} onChange={setScope} options={SCOPE_OPTIONS} width="100%" />
          </label>
        </div>
        <p className="section-desc api-scope-hint">
          {API_SCOPES.find((s) => s.value === scope)?.desc}
        </p>

        {fresh && (
          <div className="glass-panel api-fresh-key">
            <h3 className="history-card-title">
              <Check size={15} /> {fresh.label} — {SCOPE_LABEL[fresh.scope]}
            </h3>
            <p className="section-desc">
              Copy it now — only a hash of it is kept, so this is the one and only time it is shown. Lose it and you make a new one.
            </p>
            <CopyBlock value={fresh.token} label="the new API key" />
            <button className="btn btn-secondary btn-sm" onClick={() => setFresh(null)}>Done</button>
          </div>
        )}

        {loadError && (
          <p className="section-desc stat-detail-warn">The keys could not be loaded — check the server.</p>
        )}
        {keys?.length === 0 && (
          <p className="section-desc">No keys yet — the API turns down every call until there is one.</p>
        )}

        {keys?.length > 0 && (
          <div className="history-grid account-grid">
            {keys.map((k) => (
              <div className={`glass-panel history-card api-key-card${k.enabled ? '' : ' is-off'}`} key={k.id}>
                <div className="history-card-head">
                  <div>
                    <h3 className="history-card-title">{k.label || 'Unnamed key'}</h3>
                    <div className="text-muted history-card-date">
                      <code>{k.prefix}…</code>
                    </div>
                  </div>
                  <div className="history-card-actions">
                    <button
                      className="btn-icon"
                      onClick={() => toggle(k)}
                      title={k.enabled ? 'Turn this key off' : 'Turn this key back on'}
                      aria-label={k.enabled ? `Turn off ${k.label}` : `Turn on ${k.label}`}
                    >
                      <Power size={15} />
                    </button>
                    <button
                      className="btn-icon btn-icon-danger"
                      onClick={() => revoke(k)}
                      title="Revoke this key"
                      aria-label={`Revoke ${k.label}`}
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                </div>
                <div className="history-card-totals">
                  <div className="history-total-row">
                    <span className="text-muted">Access</span>
                    <span className="api-key-scope">
                      <SelectMenu
                        value={k.scope}
                        onChange={(v) => changeScope(k, v)}
                        options={SCOPE_OPTIONS}
                        width="100%"
                      />
                    </span>
                  </div>
                  <div className="history-total-row">
                    <span className="text-muted">State</span>
                    <span className={`status-pill ${k.enabled ? 'status-pill-ok' : 'status-pill-warn'}`}>
                      {k.enabled ? 'Active' : 'Off'}
                    </span>
                  </div>
                  <div className="history-total-row">
                    <span className="text-muted">Created</span>
                    <span className="account-card-value">{formatWhen(k.createdAt)}</span>
                  </div>
                  <div className="history-total-row">
                    <span className="text-muted">Last used</span>
                    <span className="account-card-value">{formatWhen(k.lastUsedAt)}</span>
                  </div>
                  <div className="history-total-row">
                    <span className="text-muted">Calls</span>
                    <span className="account-card-value">{k.requests.toLocaleString('en-GB')}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </CollapsibleCard>

      <CollapsibleCard
        title={<span className="stat-title"><Terminal size={15} /> Connecting</span>}
        storageKey="api-connecting"
      >
        <p className="section-desc">
          One base URL, one header — anything on the LAN that can make an HTTP request can drive the panel.
        </p>
        <div className="sys-rows">
          <div className="sys-row">
            <span className="sys-row-label">Version</span>
            <span className="sys-row-value">v{API_VERSION}</span>
          </div>
          <div className="sys-row">
            <span className="sys-row-label">Rate limit</span>
            <span className="sys-row-value">{limitPerMinute} calls a minute, per key</span>
          </div>
          <div className="sys-row">
            <span className="sys-row-label">Replies</span>
            <span className="sys-row-value"><code>{'{ ok: true, data }'}</code> or <code>{'{ ok: false, error }'}</code></span>
          </div>
        </div>
        <p className="section-desc">Base URL</p>
        <CopyBlock value={base} label="the base URL" />
        <p className="section-desc">Authentication — or <code>X-API-Key</code>, or <code>?api_key=</code> where a header is awkward</p>
        <CopyBlock value="Authorization: Bearer YOUR_KEY" label="the auth header" />
        <p className="section-desc">Try it</p>
        <CopyBlock value={curl} label="the example request" multiline />
        <p className="section-desc">
          <code>GET {base}</code> needs no key at all and answers with this same catalogue as JSON, so a client can discover the rest on its own.
        </p>
      </CollapsibleCard>

      <CollapsibleCard
        title={<span className="stat-title"><BookOpen size={15} /> Endpoints</span>}
        storageKey="api-endpoints"
      >
        <p className="section-desc">
          Every path below hangs off the base URL. The badge is the least access a key needs — a read key is turned away from anything above it.
        </p>
        <div className="api-groups">
          {API_GROUPS.map((group) => (
            <div className="glass-panel api-group-card" key={group.app}>
              <h3 className="history-card-title">{group.app}</h3>
              <p className="section-desc api-group-desc">{group.desc}</p>
              <div className="api-endpoint-list">
                {group.endpoints.map((e) => (
                  <div className="api-endpoint" key={`${e.method} ${e.path}`}>
                    <span className={`api-method api-method-${e.method.toLowerCase()}`}>{e.method}</span>
                    <code className="api-path">{e.path === '/' ? API_BASE : e.path}</code>
                    <span className={`status-pill api-scope-pill api-scope-${e.scope || 'open'}`}>
                      {e.scope || 'open'}
                    </span>
                    <span className="api-endpoint-desc text-muted">{e.desc}</span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </CollapsibleCard>
    </div>
  );
}
