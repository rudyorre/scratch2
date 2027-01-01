import React, { useCallback, useEffect, useState } from 'react';
import ReactDOM from 'react-dom/client';
import {
  PLATFORM_LABELS,
  buildFullDescription,
  checkCraigslistGuardrail,
  formatDollars,
  type ItemRecord,
  type Platform,
} from '../../../shared/types.ts';
import type { ActiveSession, ExtensionConfig, HubBootstrap } from '../../lib/types.ts';
import './sidepanel.css';

async function sendBg<T>(msg: Record<string, unknown>): Promise<T> {
  const res = (await chrome.runtime.sendMessage(msg)) as { ok: boolean; error?: string } & T;
  if (!res?.ok) throw new Error(res?.error ?? 'Action failed.');
  return res;
}

function SidePanelApp() {
  const [config, setConfig] = useState<ExtensionConfig | null>(null);
  const [bootstrap, setBootstrap] = useState<HubBootstrap | null>(null);
  const [session, setSession] = useState<ActiveSession>(null);
  const [showConfigForm, setShowConfigForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copyOpen, setCopyOpen] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [hubUrlInput, setHubUrlInput] = useState('http://localhost:8787');
  const [tokenInput, setTokenInput] = useState('');

  const loadAll = useCallback(async () => {
    setError(null);
    const state = await sendBg<{ config: ExtensionConfig | null; session: ActiveSession }>({
      type: 'GET_STATE',
    });
    setConfig(state.config);
    setSession(state.session);
    if (state.config) {
      setHubUrlInput(state.config.hubUrl);
      setTokenInput(state.config.token);
      const res = await sendBg<{ bootstrap: HubBootstrap }>({ type: 'FETCH_BOOTSTRAP' });
      setBootstrap(res.bootstrap);
    }
  }, []);

  useEffect(() => {
    loadAll().catch((err) => setError(err instanceof Error ? err.message : String(err)));
    const listener = (msg: { type?: string }) => {
      if (msg?.type === 'CURBSIDE_SESSION_UPDATED') {
        loadAll().catch(() => {});
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [loadAll]);

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const normalized = hubUrlInput.trim().replace(/\/+$/, '');
      const origin = new URL(normalized).origin;
      const pattern = `${origin}/*`;
      // Request scoped host permission for custom devbox domains (e.g., https://curbside.rudbase.com/*).
      const granted =
        (await chrome.permissions.contains({ origins: [pattern] })) ||
        (await chrome.permissions.request({ origins: [pattern] }));
      if (!granted) {
        throw new Error('Permission to reach your Curbside URL was declined.');
      }
      const res = await sendBg<{ bootstrap: HubBootstrap }>({
        type: 'SAVE_CONFIG',
        config: { hubUrl: normalized, token: tokenInput.trim() },
      });
      setConfig({ hubUrl: normalized, token: tokenInput.trim() });
      setBootstrap(res.bootstrap);
      setShowConfigForm(false);
      setStatusMsg('Connected to Curbside!');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not connect.');
    } finally {
      setBusy(false);
    }
  };

  const startPosting = async (item: ItemRecord) => {
    setBusy(true);
    setError(null);
    setStatusMsg(null);
    setCopyOpen(false);
    try {
      const unposted = item.targetPlatforms.filter(
        (p) => !item.listings.some((l) => l.platform === p && l.status === 'live'),
      );
      const platforms = unposted.length > 0 ? unposted : item.targetPlatforms;
      const res = await sendBg<{ session: ActiveSession }>({
        type: 'START_POST_SESSION',
        item,
        platforms,
      });
      setSession(res.session);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start posting.');
    } finally {
      setBusy(false);
    }
  };

  const fillCurrentPage = async () => {
    setBusy(true);
    setError(null);
    setStatusMsg(null);
    try {
      const res = await sendBg<{ session: ActiveSession }>({ type: 'FILL_CURRENT_TAB' });
      setSession(res.session);
    } catch (err) {
      setError(
        err instanceof Error
          ? `${err.message} (Make sure the site finished loading, or use Copy Fields below.)`
          : 'Could not fill page.',
      );
    } finally {
      setBusy(false);
    }
  };

  const finishPostStep = async (skip: boolean) => {
    setBusy(true);
    setError(null);
    setCopyOpen(false);
    try {
      const res = await sendBg<{ done: boolean; session: ActiveSession }>({
        type: 'COMPLETE_POST_STEP',
        skip,
      });
      setSession(res.session);
      await loadAll();
      if (res.done) setStatusMsg('All done posting that item!');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not advance.');
    } finally {
      setBusy(false);
    }
  };

  const startDelisting = async () => {
    setBusy(true);
    setError(null);
    setStatusMsg(null);
    try {
      const res = await sendBg<{ session: ActiveSession }>({ type: 'START_DELIST_SESSION' });
      setSession(res.session);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start take-down.');
    } finally {
      setBusy(false);
    }
  };

  const highlightDelist = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await sendBg<{ session: ActiveSession }>({ type: 'HIGHLIGHT_DELIST_TAB' });
      setSession(res.session);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not highlight button on this tab.');
    } finally {
      setBusy(false);
    }
  };

  const finishDelistStep = async (skip: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const res = await sendBg<{ done: boolean; session: ActiveSession }>({
        type: 'COMPLETE_DELIST_STEP',
        skip,
      });
      setSession(res.session);
      await loadAll();
      if (res.done) setStatusMsg('All sold ads taken down!');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not mark taken down.');
    } finally {
      setBusy(false);
    }
  };

  const copyDiagnostic = async () => {
    try {
      const res = await sendBg<{ diagnostic: string }>({ type: 'COLLECT_DIAGNOSTIC' });
      await navigator.clipboard.writeText(res.diagnostic);
      setStatusMsg('Copied sanitized page info for Rudy (no personal data included).');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read page info.');
    }
  };

  if (!config || showConfigForm) {
    return (
      <div className="panel">
        <div className="head">
          <h1>Connect Curbside</h1>
          {config && (
            <button className="btn btn-inline" onClick={() => setShowConfigForm(false)}>
              Back
            </button>
          )}
        </div>
        <div className="card">
          <p className="muted" style={{ marginTop: 0 }}>
            One-time setup: enter your Curbside URL. If you use Google Sign-In, sign into Curbside in a tab first and leave the key blank (or paste a key from <strong>Setup</strong> for local hosting).
          </p>
          {error && <div className="card error">{error}</div>}
          <form onSubmit={handleSaveConfig}>
            <label>
              <strong>Curbside URL</strong>
              <input
                className="input"
                type="url"
                placeholder="https://curbside.rudbase.com"
                value={hubUrlInput}
                onChange={(e) => setHubUrlInput(e.target.value)}
                required
              />
            </label>
            <label>
              <strong>Extension Connection Key (optional with Google Sign-In)</strong>
              <input
                className="input"
                type="password"
                placeholder="cs_..."
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
              />
            </label>
            <button className="btn btn-primary" type="submit" disabled={busy}>
              {busy ? 'Connecting…' : 'Save & Connect'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  // Active Posting Session (Uniform Side Panel Runner)
  if (session?.mode === 'post' && bootstrap) {
    const item = bootstrap.items.find((i) => i.id === session.itemId);
    const currentPlatform: Platform = session.platforms[session.index];
    const fullDesc = item ? buildFullDescription(item, bootstrap.settings) : '';
    const clGuard =
      currentPlatform === 'craigslist' && item
        ? checkCraigslistGuardrail(bootstrap.items, item.id)
        : null;

    return (
      <div className="panel">
        <div className="head">
          <h1>Posting Item</h1>
          <button
            className="btn btn-inline"
            onClick={async () => {
              await sendBg({ type: 'CANCEL_SESSION' });
              setSession(null);
            }}
          >
            Stop
          </button>
        </div>

        {error && <div className="card error">{error}</div>}
        {statusMsg && <div className="card green">{statusMsg}</div>}

        {item && (
          <div className="card">
            <strong>{item.title || 'Untitled Item'}</strong>
            <div className="muted">
              {formatDollars(item.priceCents, item.isFree)} · {item.photos.length} photos
            </div>

            <ul className="step-list">
              {session.platforms.map((p, idx) => (
                <li
                  key={p}
                  className={idx === session.index ? 'current' : idx < session.index ? 'done' : ''}
                >
                  {idx < session.index ? '✓' : idx === session.index ? '▶' : '○'} {idx + 1}.{' '}
                  {PLATFORM_LABELS[p]}
                </li>
              ))}
            </ul>
          </div>
        )}

        {clGuard && clGuard.warnings.length > 0 && (
          <div className="card amber">
            <strong>Heads-up for Craigslist:</strong>
            {clGuard.warnings.map((w) => (
              <p key={w} style={{ margin: '6px 0 0', fontSize: 14 }}>
                {w}
              </p>
            ))}
          </div>
        )}

        <div className="card">
          <strong>
            Step {session.index + 1} of {session.platforms.length}: {PLATFORM_LABELS[currentPlatform]}
          </strong>

          {session.autoCapturedUrl && (
            <div className="card green" style={{ marginTop: 10, marginBottom: 0 }}>
              <strong>✓ Live listing saved automatically!</strong>
            </div>
          )}

          {session.lastFill && (
            <div style={{ marginTop: 10 }}>
              {session.lastFill.filledFields.map((f) => (
                <div key={f} style={{ color: '#0f5235', fontWeight: 700 }}>
                  ✓ {f} filled
                </div>
              ))}
              {session.lastFill.missingFields.map((f) => (
                <div key={f} style={{ color: '#9a5b00', fontWeight: 700 }}>
                  ⚠ {f}
                </div>
              ))}
              <p className="muted" style={{ marginBottom: 4 }}>
                {session.lastFill.hint}
              </p>
            </div>
          )}

          {!session.lastFill && (
            <p className="muted">
              Wait for the {PLATFORM_LABELS[currentPlatform]} page on the left to finish loading, then click{' '}
              <strong>Fill This Page</strong>. Nothing gets posted until you click Post yourself.
            </p>
          )}

          <button className="btn btn-primary" disabled={busy} onClick={fillCurrentPage}>
            {busy ? 'Filling Page…' : session.lastFill ? 'Fill Page Again' : 'Fill This Page'}
          </button>

          <button className="btn" disabled={busy} onClick={() => finishPostStep(false)}>
            {session.index + 1 < session.platforms.length
              ? `I Posted It → Next: ${PLATFORM_LABELS[session.platforms[session.index + 1]]}`
              : 'I Posted It → All Done ✓'}
          </button>

          <button className="btn" onClick={() => setCopyOpen((v) => !v)}>
            {copyOpen ? 'Hide Copy Buttons ▴' : 'Copy Fields Manually ▾'}
          </button>

          {copyOpen && item && (
            <div className="copy-grid">
              <button
                className="btn"
                onClick={async () => {
                  await navigator.clipboard.writeText(item.title);
                  setStatusMsg('Copied Title!');
                }}
              >
                Copy Title
              </button>
              <button
                className="btn"
                onClick={async () => {
                  await navigator.clipboard.writeText(
                    item.isFree ? '0' : String(Math.round(item.priceCents / 100)),
                  );
                  setStatusMsg('Copied Price!');
                }}
              >
                Copy Price
              </button>
              <button
                className="btn"
                style={{ gridColumn: '1 / -1' }}
                onClick={async () => {
                  await navigator.clipboard.writeText(fullDesc);
                  setStatusMsg('Copied Full Description!');
                }}
              >
                Copy Full Description
              </button>
            </div>
          )}

          <button className="btn" disabled={busy} onClick={() => finishPostStep(true)}>
            Skip {PLATFORM_LABELS[currentPlatform]}
          </button>
        </div>

        <button className="btn" style={{ fontSize: 14, minHeight: 38 }} onClick={copyDiagnostic}>
          Copy Page Info (For Rudy)
        </button>
      </div>
    );
  }

  // Active Take-Down Session (Uniform Close-Out Runner)
  if (session?.mode === 'delist') {
    const task = session.tasks[session.index];
    return (
      <div className="panel">
        <div className="head">
          <h1>Take Down Sold Ads</h1>
          <button
            className="btn btn-inline"
            onClick={async () => {
              await sendBg({ type: 'CANCEL_SESSION' });
              setSession(null);
            }}
          >
            Stop
          </button>
        </div>

        {error && <div className="card error">{error}</div>}

        <div className="card">
          <strong>
            {session.index + 1} of {session.tasks.length}: {task.itemTitle}
          </strong>
          <div className="muted" style={{ marginTop: 4 }}>
            Site: <strong>{PLATFORM_LABELS[task.platform]}</strong>
          </div>
          <p className="muted">
            {session.lastHint ??
              'Wait for the page on the left to load, click Highlight Delete Button, confirm on the site, then click Taken Down.'}
          </p>

          <button className="btn" disabled={busy} onClick={highlightDelist}>
            Highlight Delete / Sold Button
          </button>
          <button className="btn btn-primary" disabled={busy} onClick={() => finishDelistStep(false)}>
            {session.index + 1 < session.tasks.length ? 'Taken Down → Next Ad' : 'Taken Down → All Done ✓'}
          </button>
          <button className="btn" disabled={busy} onClick={() => finishDelistStep(true)}>
            Skip For Now
          </button>
        </div>
      </div>
    );
  }

  // Default Home Queue inside Side Panel
  const readyItems = bootstrap?.items.filter((i) => i.status === 'ready') ?? [];
  const activeWithUnposted =
    bootstrap?.items.filter(
      (i) =>
        i.status === 'active' &&
        i.targetPlatforms.some((p) => !i.listings.some((l) => l.platform === p && l.status === 'live')),
    ) ?? [];
  const pendingTakedowns = bootstrap?.scoreboard.pendingTakedownCount ?? 0;

  return (
    <div className="panel">
      <div className="head">
        <h1>Curbside</h1>
        <div className="row">
          <button className="btn btn-inline" onClick={() => loadAll().catch(() => {})}>
            Refresh
          </button>
          <button className="btn btn-inline" onClick={() => setShowConfigForm(true)}>
            Setup
          </button>
        </div>
      </div>

      {error && <div className="card error">{error}</div>}
      {statusMsg && <div className="card green">{statusMsg}</div>}

      {bootstrap && (
        <div className="card green">
          <strong>
            {formatDollars(bootstrap.scoreboard.earnedCents)} Made · {bootstrap.scoreboard.clearedCount}{' '}
            Things Gone
          </strong>
          <div className="muted">
            <a href={config.hubUrl} target="_blank" rel="noreferrer">
              Open Full Curbside App ↗
            </a>
          </div>
        </div>
      )}

      {pendingTakedowns > 0 && (
        <div className="card amber">
          <strong>
            {pendingTakedowns} sold {pendingTakedowns === 1 ? 'ad needs' : 'ads need'} take-down
          </strong>
          <button className="btn btn-amber" disabled={busy} onClick={startDelisting}>
            Take Down Sold Ads ({pendingTakedowns})
          </button>
        </div>
      )}

      <div className="card">
        <strong>Ready to Post ({readyItems.length})</strong>
        {readyItems.length === 0 ? (
          <p className="muted" style={{ marginBottom: 0 }}>
            Nothing waiting to post. Snap photos on your iPhone in Curbside and hit Refresh!
          </p>
        ) : (
          readyItems.map((item) => (
            <div
              key={item.id}
              style={{ borderTop: '1px solid var(--border)', paddingTop: 10, marginTop: 10 }}
            >
              <strong>{item.title || '(Untitled Item)'}</strong>
              <div className="muted">
                {formatDollars(item.priceCents, item.isFree)} ·{' '}
                {item.targetPlatforms.map((p) => PLATFORM_LABELS[p]).join(', ')}
              </div>
              <button className="btn btn-primary" disabled={busy} onClick={() => startPosting(item)}>
                Start Posting →
              </button>
            </div>
          ))
        )}
      </div>

      {activeWithUnposted.length > 0 && (
        <div className="card">
          <strong>Finish Posting ({activeWithUnposted.length})</strong>
          {activeWithUnposted.map((item) => {
            const remaining = item.targetPlatforms.filter(
              (p) => !item.listings.some((l) => l.platform === p && l.status === 'live'),
            );
            return (
              <div
                key={item.id}
                style={{ borderTop: '1px solid var(--border)', paddingTop: 10, marginTop: 10 }}
              >
                <strong>{item.title || '(Untitled Item)'}</strong>
                <div className="muted">
                  Still left: {remaining.map((p) => PLATFORM_LABELS[p]).join(', ')}
                </div>
                <button className="btn" disabled={busy} onClick={() => startPosting(item)}>
                  Post to Remaining Sites →
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <SidePanelApp />
  </React.StrictMode>,
);
