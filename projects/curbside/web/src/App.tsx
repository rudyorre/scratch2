import React, { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  CATEGORIES,
  CATEGORY_LABELS,
  CONDITIONS,
  CONDITION_LABELS,
  PLATFORMS,
  PLATFORM_CREATE_URLS,
  PLATFORM_LABELS,
  PLATFORM_MANAGE_URLS,
  QUICK_DETAIL_CHIPS,
  buildEbaySoldCompsUrl,
  buildFullDescription,
  daysSince,
  formatDollars,
  type CurbsideSettings,
  type ItemCategory,
  type ItemCondition,
  type ItemRecord,
  type Platform,
  type ScoreboardStats,
} from '../../shared/types.ts';
import { api, type ApiTokenInfo, type AuthStatus } from './api.ts';

type ViewMode = 'home' | 'editor' | 'setup' | 'quick-photo';
type HomeTab = 'ready' | 'active' | 'sold';

function getQuickPhotoIdFromUrl(): string | null {
  const match = window.location.pathname.match(/^\/quick-photo\/([^/]+)$/);
  return match ? decodeURIComponent(match[1]) : null;
}

export function App() {
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [items, setItems] = useState<ItemRecord[]>([]);
  const [settings, setSettings] = useState<CurbsideSettings | null>(null);
  const [scoreboard, setScoreboard] = useState<ScoreboardStats | null>(null);
  const [view, setView] = useState<ViewMode>(() => (getQuickPhotoIdFromUrl() ? 'quick-photo' : 'home'));
  const [quickPhotoId] = useState<string | null>(() => getQuickPhotoIdFromUrl());
  const [tab, setTab] = useState<HomeTab>('ready');
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [soldModalItem, setSoldModalItem] = useState<ItemRecord | null>(null);
  const [phonePostItem, setPhonePostItem] = useState<ItemRecord | null>(null);
  const [takedownOpen, setTakedownOpen] = useState(false);
  const [toast, setToast] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const showToast = useCallback((kind: 'success' | 'error', text: string) => {
    setToast({ kind, text });
    window.setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 5000);
  }, []);

  const refreshData = useCallback(async () => {
    const data = await api.bootstrap();
    setItems(data.items);
    setSettings(data.settings);
    setScoreboard(data.scoreboard);
  }, []);

  const checkAuth = useCallback(async () => {
    const status = await api.authStatus();
    setAuth(status);
    if (status.authenticated) {
      await refreshData();
    }
  }, [refreshData]);

  useEffect(() => {
    checkAuth().catch((err) => showToast('error', err.message));
  }, [checkAuth, showToast]);

  if (!auth) {
    return (
      <div className="shell">
        <div className="card">Loading Curbside…</div>
      </div>
    );
  }

  if (auth.needsSetup || !auth.authenticated) {
    return (
      <AuthScreen
        needsSetup={auth.needsSetup}
        onAuthed={async () => {
          await checkAuth();
          showToast('success', 'Signed in!');
        }}
      />
    );
  }

  if (view === 'quick-photo' && quickPhotoId) {
    return (
      <QuickPhotoPhoneScreen
        itemId={quickPhotoId}
        onDone={() => {
          window.history.replaceState({}, '', '/');
          setView('home');
          refreshData().catch(() => {});
        }}
      />
    );
  }

  const readyItems = items.filter((i) => i.status === 'ready');
  const activeItems = items.filter((i) => i.status === 'active');
  const soldItems = items.filter((i) => i.status === 'sold' || i.status === 'donated');
  const pendingTakedownItems = items.filter((i) =>
    i.listings.some((l) => l.status === 'delist_pending'),
  );

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-dot" aria-hidden="true">
            C
          </div>
          <h1>Curbside</h1>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          {view !== 'home' ? (
            <button className="btn btn-small" onClick={() => setView('home')}>
              ← Back Home
            </button>
          ) : (
            <button className="btn btn-small" onClick={() => setView('setup')}>
              Setup
            </button>
          )}
        </div>
      </header>

      {toast && (
        <div className={`banner ${toast.kind === 'error' ? 'error' : 'success'}`} role="status">
          <strong>{toast.text}</strong>
          <button className="btn btn-small" onClick={() => setToast(null)}>
            Dismiss
          </button>
        </div>
      )}

      {view === 'setup' && settings && (
        <SetupScreen
          settings={settings}
          authProvider={auth.authProvider}
          onSaved={async () => {
            await refreshData();
            showToast('success', 'Settings saved.');
          }}
          onLogout={async () => {
            if (auth.authProvider === 'cloudflare') {
              window.location.href = '/cdn-cgi/access/logout';
              return;
            }
            await api.logout();
            setView('home');
            await checkAuth();
          }}
        />
      )}

      {view === 'editor' && settings && (
        <ItemEditor
          existing={editingItemId ? items.find((i) => i.id === editingItemId) ?? null : null}
          settings={settings}
          onSaved={async (savedItem, addAnother) => {
            await refreshData();
            if (addAnother) {
              setEditingItemId(null);
              showToast('success', `Saved "${savedItem.title || 'item'}". Ready for the next one!`);
            } else {
              setEditingItemId(null);
              setView('home');
              setTab(savedItem.status === 'active' ? 'active' : 'ready');
              showToast('success', `Saved "${savedItem.title || 'item'}".`);
            }
          }}
          onCancel={() => {
            setEditingItemId(null);
            setView('home');
          }}
        />
      )}

      {view === 'home' && scoreboard && settings && (
        <>
          <section className="scoreboard" aria-label="Progress summary">
            <div className="stat-card earned">
              <div className="stat-value">{formatDollars(scoreboard.earnedCents)}</div>
              <div className="stat-label">Cash Made</div>
            </div>
            <div className="stat-card">
              <div className="stat-value">{scoreboard.clearedCount}</div>
              <div className="stat-label">Things Gone</div>
            </div>
            <div className="stat-card">
              <div className="stat-value">{scoreboard.activeCount}</div>
              <div className="stat-label">For Sale Now</div>
            </div>
          </section>

          {scoreboard.pendingTakedownCount > 0 && (
            <div className="banner">
              <div>
                <strong>
                  {scoreboard.pendingTakedownCount} sold{' '}
                  {scoreboard.pendingTakedownCount === 1 ? 'ad still needs' : 'ads still need'} to be taken down
                </strong>
                <div className="hint" style={{ marginTop: 2 }}>
                  Open the Curbside Side Panel in Windows Chrome to take them down in one sweep, or close them below.
                </div>
              </div>
              <button className="btn btn-amber" onClick={() => setTakedownOpen(true)}>
                View Take-Down List
              </button>
            </div>
          )}

          <button
            className="btn btn-primary btn-giant"
            onClick={() => {
              setEditingItemId(null);
              setView('editor');
            }}
          >
            + Add Something to Sell
          </button>

          <nav className="tabs" aria-label="Item lists">
            <button
              className={`tab-btn ${tab === 'ready' ? 'active' : ''}`}
              onClick={() => setTab('ready')}
            >
              Ready to Post ({readyItems.length})
            </button>
            <button
              className={`tab-btn ${tab === 'active' ? 'active' : ''}`}
              onClick={() => setTab('active')}
            >
              For Sale ({activeItems.length})
            </button>
            <button
              className={`tab-btn ${tab === 'sold' ? 'active' : ''}`}
              onClick={() => setTab('sold')}
            >
              Sold ({soldItems.length})
            </button>
          </nav>

          {tab === 'ready' && (
            <>
              {readyItems.length === 0 ? (
                <div className="card empty-state">
                  Nothing waiting to post right now. Tap <strong>+ Add Something to Sell</strong> to snap photos of the next thing in the garage!
                </div>
              ) : (
                readyItems.map((item) => (
                  <ItemCard
                    key={item.id}
                    item={item}
                    settings={settings}
                    onEdit={() => {
                      setEditingItemId(item.id);
                      setView('editor');
                    }}
                    onMarkSold={() => setSoldModalItem(item)}
                    onPhonePost={() => setPhonePostItem(item)}
                    onRefresh={refreshData}
                    showToast={showToast}
                  />
                ))
              )}
            </>
          )}

          {tab === 'active' && (
            <>
              {activeItems.length === 0 ? (
                <div className="card empty-state">
                  No active listings yet. Open the <strong>Curbside</strong> icon in Windows Chrome to post your ready items!
                </div>
              ) : (
                activeItems.map((item) => (
                  <ItemCard
                    key={item.id}
                    item={item}
                    settings={settings}
                    onEdit={() => {
                      setEditingItemId(item.id);
                      setView('editor');
                    }}
                    onMarkSold={() => setSoldModalItem(item)}
                    onPhonePost={() => setPhonePostItem(item)}
                    onRefresh={refreshData}
                    showToast={showToast}
                  />
                ))
              )}
            </>
          )}

          {tab === 'sold' && (
            <>
              {soldItems.length === 0 ? (
                <div className="card empty-state">
                  Items you sell or donate will show up here as your clear-out trophy wall.
                </div>
              ) : (
                soldItems.map((item) => (
                  <ItemCard
                    key={item.id}
                    item={item}
                    settings={settings}
                    onEdit={() => {
                      setEditingItemId(item.id);
                      setView('editor');
                    }}
                    onMarkSold={() => setSoldModalItem(item)}
                    onPhonePost={() => setPhonePostItem(item)}
                    onRefresh={refreshData}
                    showToast={showToast}
                  />
                ))
              )}
            </>
          )}
        </>
      )}

      {soldModalItem && (
        <MarkSoldModal
          item={soldModalItem}
          onClose={() => setSoldModalItem(null)}
          onConfirmed={async (earnedText) => {
            setSoldModalItem(null);
            await refreshData();
            showToast('success', earnedText);
          }}
        />
      )}

      {phonePostItem && settings && (
        <PhoneQuickPostModal
          item={phonePostItem}
          settings={settings}
          onClose={() => setPhonePostItem(null)}
          onUpdated={async () => {
            await refreshData();
          }}
          showToast={showToast}
        />
      )}

      {takedownOpen && (
        <TakedownModal
          items={pendingTakedownItems}
          onClose={() => setTakedownOpen(false)}
          onClosedListing={async () => {
            await refreshData();
          }}
        />
      )}
    </div>
  );
}

function AuthScreen({ needsSetup, onAuthed }: { needsSetup: boolean; onAuthed: () => Promise<void> }) {
  const [username, setUsername] = useState(needsSetup ? 'dad' : '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (needsSetup) {
        await api.setup(username, password);
      } else {
        await api.login(username, password);
      }
      await onAuthed();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="shell" style={{ maxWidth: 480, paddingTop: 42 }}>
      <div className="card">
        <div className="brand" style={{ marginBottom: 14 }}>
          <div className="brand-dot">C</div>
          <h1>Curbside</h1>
        </div>
        <h2 style={{ marginTop: 0 }}>
          {needsSetup ? 'Create Your Login (One-Time Setup)' : 'Sign In'}
        </h2>
        <p className="hint" style={{ marginTop: 0, marginBottom: 18 }}>
          {needsSetup
            ? 'Pick a simple username and password. Your browser and iPhone can save it so you do not have to type it again.'
            : 'Sign in once and this device will stay logged in.'}
        </p>

        {error && <div className="banner error">{error}</div>}

        <form onSubmit={submit}>
          <div className="field">
            <label htmlFor="auth-user">Username</label>
            <input
              id="auth-user"
              className="input"
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="auth-pass">Password</label>
            <input
              id="auth-pass"
              className="input"
              type="password"
              autoComplete={needsSetup ? 'new-password' : 'current-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={6}
            />
          </div>
          <button className="btn btn-primary btn-giant" type="submit" disabled={busy}>
            {busy ? 'Please wait…' : needsSetup ? 'Create Login & Start' : 'Sign In'}
          </button>
        </form>
      </div>
    </div>
  );
}

function ItemCard({
  item,
  settings,
  onEdit,
  onMarkSold,
  onPhonePost,
  onRefresh,
  showToast,
}: {
  item: ItemRecord;
  settings: CurbsideSettings;
  onEdit: () => void;
  onMarkSold: () => void;
  onPhonePost: () => void;
  onRefresh: () => Promise<void>;
  showToast: (kind: 'success' | 'error', text: string) => void;
}) {
  const daysListed = daysSince(item.listedAt);
  const isStale = item.status === 'active' && daysListed >= settings.staleDays;
  const cover = item.photos[0];
  const pendingCloses = item.listings.filter((l) => l.status === 'delist_pending');

  const handleDropPrice = async () => {
    const dropAmount = item.priceCents >= 2000 ? 1000 : 500;
    await api.dropPrice(item.id, dropAmount);
    await onRefresh();
    showToast('success', `Dropped price on "${item.title || 'item'}".`);
  };

  const handleMakeFree = async () => {
    await api.makeFree(item.id);
    await onRefresh();
    showToast('success', `Updated "${item.title || 'item'}" to Free.`);
  };

  const handleDonated = async () => {
    await api.markDonated(item.id);
    await onRefresh();
    showToast('success', `Marked "${item.title || 'item'}" as donated/cleared!`);
  };

  const handleUndoSold = async () => {
    await api.undoSold(item.id);
    await onRefresh();
    showToast('success', `Moved "${item.title || 'item'}" back to For Sale.`);
  };

  return (
    <article className="card">
      <div className="item-card">
        {cover ? (
          <img className="thumb" src={cover.url} alt={item.title || 'Item photo'} />
        ) : (
          <div className="thumb">No photo yet</div>
        )}
        <div>
          <div className="item-head">
            <h2 className="item-title">{item.title || '(Untitled — tap Edit to name)'}</h2>
            <div className="item-price">
              {item.status === 'sold'
                ? `Sold ${formatDollars(item.soldPriceCents ?? item.priceCents)}`
                : item.status === 'donated'
                  ? 'Donated / Cleared'
                  : formatDollars(item.priceCents, item.isFree)}
            </div>
          </div>

          <div className="hint" style={{ marginTop: 4 }}>
            {CONDITION_LABELS[item.condition]} · {CATEGORY_LABELS[item.category]} · {item.photos.length}{' '}
            {item.photos.length === 1 ? 'photo' : 'photos'}
            {item.status === 'active' && item.listedAt ? ` · Up for ${daysListed} ${daysListed === 1 ? 'day' : 'days'}` : ''}
          </div>

          <div className="pills">
            {item.targetPlatforms.map((platform) => {
              const listing = item.listings.find((l) => l.platform === platform);
              if (listing?.status === 'live') {
                return (
                  <span key={platform} className="pill live">
                    ✓ {PLATFORM_LABELS[platform]}
                  </span>
                );
              }
              if (listing?.status === 'delist_pending') {
                return (
                  <span key={platform} className="pill pending">
                    Needs Take-Down: {PLATFORM_LABELS[platform]}
                  </span>
                );
              }
              if (listing?.status === 'closed') {
                return (
                  <span key={platform} className="pill closed">
                    Taken Down: {PLATFORM_LABELS[platform]}
                  </span>
                );
              }
              return (
                <span key={platform} className="pill">
                  Not Posted: {PLATFORM_LABELS[platform]}
                </span>
              );
            })}
          </div>

          {isStale && (
            <div className="stale-box">
              <strong>Up for {daysListed} days — want to move it faster?</strong>
              <div className="actions">
                {!item.isFree && item.priceCents > 500 && (
                  <button className="btn btn-small" onClick={handleDropPrice}>
                    Drop Price {item.priceCents >= 2000 ? '$10' : '$5'}
                  </button>
                )}
                {!item.isFree && (
                  <button className="btn btn-small" onClick={handleMakeFree}>
                    Make it Free
                  </button>
                )}
                <button className="btn btn-small" onClick={handleDonated}>
                  Donate / Toss
                </button>
              </div>
            </div>
          )}

          <div className="actions">
            {item.status !== 'sold' && item.status !== 'donated' ? (
              <>
                <button className="btn btn-primary btn-small" onClick={onMarkSold}>
                  Mark as Sold
                </button>
                <button className="btn btn-small" onClick={onPhonePost}>
                  Post / Copy Details
                </button>
                <button className="btn btn-small" onClick={onEdit}>
                  Edit
                </button>
              </>
            ) : (
              <>
                <button className="btn btn-small" onClick={handleUndoSold}>
                  Undo Sold
                </button>
                {pendingCloses.length > 0 && (
                  <span className="hint" style={{ alignSelf: 'center', margin: 0 }}>
                    Still needs take-down on {pendingCloses.map((l) => PLATFORM_LABELS[l.platform]).join(', ')}.
                  </span>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}

function ItemEditor({
  existing,
  settings,
  onSaved,
  onCancel,
}: {
  existing: ItemRecord | null;
  settings: CurbsideSettings;
  onSaved: (item: ItemRecord, addAnother: boolean) => Promise<void>;
  onCancel: () => void;
}) {
  const [itemId, setItemId] = useState<string | null>(existing?.id ?? null);
  const [title, setTitle] = useState(existing?.title ?? '');
  const [priceText, setPriceText] = useState(
    existing && !existing.isFree && existing.priceCents > 0 ? String(existing.priceCents / 100) : '',
  );
  const [isFree, setIsFree] = useState(existing?.isFree ?? false);
  const [condition, setCondition] = useState<ItemCondition>(existing?.condition ?? 'good');
  const [category, setCategory] = useState<ItemCategory>(existing?.category ?? 'other');
  const [description, setDescription] = useState(existing?.description ?? '');
  const [targetPlatforms, setTargetPlatforms] = useState<Platform[]>(
    existing?.targetPlatforms ?? settings.defaultPlatforms,
  );
  const [photos, setPhotos] = useState(existing?.photos ?? []);
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [qrVisible, setQrVisible] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const ensureDraftId = useCallback(async (): Promise<string> => {
    if (itemId) return itemId;
    const priceNum = Number(priceText);
    const priceCents = !isFree && Number.isFinite(priceNum) && priceNum > 0 ? Math.round(priceNum * 100) : 0;
    const created = await api.createItem({
      title,
      description,
      condition,
      category,
      priceCents,
      isFree,
      targetPlatforms,
    });
    setItemId(created.item.id);
    return created.item.id;
  }, [itemId, title, description, condition, category, priceText, isFree, targetPlatforms]);

  // Poll for photos uploaded via iPhone QR bridge while QR box is open.
  useEffect(() => {
    if (!qrVisible || !itemId) return;
    const timer = window.setInterval(async () => {
      try {
        const res = await api.getItem(itemId);
        setPhotos(res.item.photos);
      } catch {
        // Ignore transient network hiccups during polling.
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [qrVisible, itemId]);

  const handleOpenQr = async () => {
    setError(null);
    try {
      const id = await ensureDraftId();
      const targetUrl = `${window.location.origin}/quick-photo/${id}`;
      const qr = await QRCode.toDataURL(targetUrl, { width: 220, margin: 1 });
      setQrDataUrl(qr);
      setQrVisible(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open phone QR code.');
    }
  };

  const handleFileChange = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      const id = await ensureDraftId();
      const res = await api.uploadPhotos(id, files);
      setPhotos(res.item.photos);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Photo upload failed.');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleRemovePhoto = async (photoId: string) => {
    await api.deletePhoto(photoId);
    setPhotos((prev) => prev.filter((p) => p.id !== photoId));
  };

  const togglePlatform = (platform: Platform) => {
    setTargetPlatforms((prev) => {
      if (prev.includes(platform)) {
        return prev.length === 1 ? prev : prev.filter((p) => p !== platform);
      }
      return [...prev, platform];
    });
  };

  const appendQuickChip = (chip: string) => {
    setDescription((prev) => {
      if (prev.includes(chip)) return prev;
      return prev.trim() ? `${prev.trim()} ${chip}` : chip;
    });
  };

  const save = async (addAnother: boolean) => {
    setSaving(true);
    setError(null);
    try {
      const priceNum = Number(priceText);
      const priceCents = !isFree && Number.isFinite(priceNum) && priceNum > 0 ? Math.round(priceNum * 100) : 0;
      let saved: ItemRecord;
      if (itemId) {
        const res = await api.updateItem(itemId, {
          title,
          description,
          condition,
          category,
          priceCents,
          isFree,
          targetPlatforms,
        });
        saved = res.item;
      } else {
        const res = await api.createItem({
          title,
          description,
          condition,
          category,
          priceCents,
          isFree,
          targetPlatforms,
        });
        saved = res.item;
      }

      if (addAnother) {
        setItemId(null);
        setTitle('');
        setPriceText('');
        setIsFree(false);
        setCondition('good');
        setCategory('other');
        setDescription('');
        setPhotos([]);
        setQrVisible(false);
        setQrDataUrl(null);
      }
      await onSaved(saved, addAnother);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save item.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!itemId) return;
    if (!window.confirm('Delete this item permanently?')) return;
    await api.deleteItem(itemId);
    onCancel();
  };

  const footerPreview = buildFullDescription({ description, condition }, settings);

  return (
    <div className="card">
      <h2 style={{ marginTop: 0 }}>{existing ? 'Edit Item' : 'Add Something to Sell'}</h2>
      {error && <div className="banner error">{error}</div>}

      <div className="field">
        <label>1. Photos</label>
        <div className="actions" style={{ marginTop: 0 }}>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/heic,image/heif,image/*"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => handleFileChange(e.target.files)}
          />
          <button
            type="button"
            className="btn btn-primary"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
          >
            {uploading ? 'Uploading photos…' : 'Take or Pick Photos'}
          </button>
          <button type="button" className="btn" onClick={handleOpenQr}>
            Add Photos from iPhone QR
          </button>
        </div>
        <div className="hint">
          Location data (GPS) is automatically removed from every photo for privacy.
        </div>

        {qrVisible && qrDataUrl && (
          <div className="qr-box">
            <img src={qrDataUrl} alt="Scan with iPhone camera to add photos" />
            <div style={{ flex: 1, minWidth: 200 }}>
              <strong>Point your iPhone camera at this square</strong>
              <p className="hint" style={{ marginBottom: 10 }}>
                Tap the yellow link on your iPhone, snap your photos, and they will pop right onto this screen.
              </p>
              <button type="button" className="btn btn-small" onClick={() => setQrVisible(false)}>
                Hide QR Code
              </button>
            </div>
          </div>
        )}

        {photos.length > 0 && (
          <div className="photo-grid">
            {photos.map((p) => (
              <div key={p.id} className="photo-tile">
                <img src={p.url} alt="Item" />
                <button
                  type="button"
                  className="photo-remove"
                  onClick={() => handleRemovePhoto(p.id)}
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="field">
        <label htmlFor="item-title">2. What is it?</label>
        <input
          id="item-title"
          className="input"
          placeholder='Example: Craftsman 21" Lawn Mower'
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
      </div>

      <div className="field">
        <label htmlFor="item-price">3. Price</label>
        <div className="price-row">
          <div className="price-input-wrap">
            <span>$</span>
            <input
              id="item-price"
              type="number"
              inputMode="decimal"
              min="0"
              step="1"
              placeholder="0"
              disabled={isFree}
              value={isFree ? '0' : priceText}
              onChange={(e) => setPriceText(e.target.value)}
            />
          </div>
          <button
            type="button"
            className={`chip ${isFree ? 'selected' : ''}`}
            onClick={() => setIsFree((prev) => !prev)}
          >
            {isFree ? '✓ Free' : 'Make it Free'}
          </button>
          {title.trim().length >= 3 && (
            <a
              className="btn btn-small"
              href={buildEbaySoldCompsUrl(title)}
              target="_blank"
              rel="noreferrer"
            >
              Check Sold Prices on eBay ↗
            </a>
          )}
        </div>
      </div>

      <div className="field">
        <label>Condition (tap one)</label>
        <div className="chip-grid">
          {CONDITIONS.map((c) => (
            <button
              key={c}
              type="button"
              className={`chip ${condition === c ? 'selected' : ''}`}
              onClick={() => setCondition(c)}
            >
              {CONDITION_LABELS[c]}
            </button>
          ))}
        </div>
      </div>

      <div className="field">
        <label>Category (tap one)</label>
        <div className="chip-grid">
          {CATEGORIES.map((c) => (
            <button
              key={c}
              type="button"
              className={`chip ${category === c ? 'selected' : ''}`}
              onClick={() => setCategory(c)}
            >
              {CATEGORY_LABELS[c]}
            </button>
          ))}
        </div>
      </div>

      <div className="field">
        <label htmlFor="item-desc">Quick Details (optional)</label>
        <div className="chip-grid" style={{ marginBottom: 10 }}>
          {QUICK_DETAIL_CHIPS.map((chip) => (
            <button
              key={chip}
              type="button"
              className="chip"
              onClick={() => appendQuickChip(chip)}
            >
              + {chip}
            </button>
          ))}
        </div>
        <textarea
          id="item-desc"
          className="textarea"
          placeholder="Add any quick note (or leave blank — your pickup note below is added automatically)."
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </div>

      <div className="field">
        <label>Full Ad Text Preview</label>
        <div className="footer-preview">{footerPreview}</div>
      </div>

      <div className="field">
        <label>Where do you want to post this?</label>
        <div className="chip-grid">
          {PLATFORMS.map((p) => (
            <button
              key={p}
              type="button"
              className={`chip ${targetPlatforms.includes(p) ? 'selected' : ''}`}
              onClick={() => togglePlatform(p)}
            >
              {targetPlatforms.includes(p) ? '✓ ' : ''}
              {PLATFORM_LABELS[p]}
            </button>
          ))}
        </div>
        <div className="hint">Nothing gets posted until YOU click each site&apos;s final Post button.</div>
      </div>

      <div className="actions">
        <button type="button" className="btn btn-primary" disabled={saving} onClick={() => save(false)}>
          {saving ? 'Saving…' : 'Save Item'}
        </button>
        {!existing && (
          <button type="button" className="btn" disabled={saving} onClick={() => save(true)}>
            Save &amp; Add Another
          </button>
        )}
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
        {itemId && (
          <button type="button" className="btn btn-danger" onClick={handleDelete}>
            Delete
          </button>
        )}
      </div>
    </div>
  );
}

function QuickPhotoPhoneScreen({ itemId, onDone }: { itemId: string; onDone: () => void }) {
  const [item, setItem] = useState<ItemRecord | null>(null);
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    api
      .getItem(itemId)
      .then((res) => setItem(res.item))
      .catch((err) => setMessage(err.message));
  }, [itemId]);

  const handleUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    setMessage(null);
    try {
      const res = await api.uploadPhotos(itemId, files);
      setItem(res.item);
      setMessage(`Sent ${files.length} ${files.length === 1 ? 'photo' : 'photos'} to your computer!`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  return (
    <div className="shell" style={{ maxWidth: 520 }}>
      <div className="card">
        <h1 style={{ marginTop: 0 }}>Send Photos to Computer</h1>
        <p className="hint" style={{ marginTop: 0 }}>
          Item: <strong>{item?.title || 'New Item'}</strong>
        </p>

        {message && <div className="banner success">{message}</div>}

        <input
          ref={inputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp,image/heic,image/heif,image/*"
          capture="environment"
          multiple
          style={{ display: 'none' }}
          onChange={(e) => handleUpload(e.target.files)}
        />
        <button
          className="btn btn-primary btn-giant"
          disabled={uploading}
          onClick={() => inputRef.current?.click()}
        >
          {uploading ? 'Sending Photos…' : 'Take Photos Now'}
        </button>

        {item && item.photos.length > 0 && (
          <div className="photo-grid">
            {item.photos.map((p) => (
              <div key={p.id} className="photo-tile">
                <img src={p.url} alt="Uploaded" />
              </div>
            ))}
          </div>
        )}

        <div className="actions" style={{ marginTop: 18 }}>
          <button className="btn" style={{ width: '100%' }} onClick={onDone}>
            Done — Go to Home Screen
          </button>
        </div>
      </div>
    </div>
  );
}

function MarkSoldModal({
  item,
  onClose,
  onConfirmed,
}: {
  item: ItemRecord;
  onClose: () => void;
  onConfirmed: (text: string) => Promise<void>;
}) {
  const [soldDollars, setSoldDollars] = useState(
    item.isFree ? '0' : String(Math.round(item.priceCents / 100)),
  );
  const [soldPlatform, setSoldPlatform] = useState<string>('facebook');
  const [alreadyClosed, setAlreadyClosed] = useState(false);
  const [busy, setBusy] = useState(false);

  const confirm = async () => {
    setBusy(true);
    try {
      const n = Number(soldDollars);
      const cents = Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : item.priceCents;
      await api.markSold(item.id, {
        soldPriceCents: cents,
        soldPlatform,
        alreadyClosedOnSoldPlatform: alreadyClosed,
      });
      await onConfirmed(`Nice! Marked "${item.title || 'item'}" sold for ${formatDollars(cents)}.`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true">
      <div className="modal">
        <h2>Mark as Sold</h2>
        <p style={{ marginTop: 0 }}>
          <strong>{item.title || 'Item'}</strong>
        </p>

        <div className="field">
          <label htmlFor="sold-price">How much did you get?</label>
          <div className="price-input-wrap">
            <span>$</span>
            <input
              id="sold-price"
              type="number"
              inputMode="decimal"
              min="0"
              value={soldDollars}
              onChange={(e) => setSoldDollars(e.target.value)}
            />
          </div>
        </div>

        <div className="field">
          <label>Where did it sell?</label>
          <div className="chip-grid">
            {[...PLATFORMS, 'other' as const].map((p) => (
              <button
                key={p}
                type="button"
                className={`chip ${soldPlatform === p ? 'selected' : ''}`}
                onClick={() => setSoldPlatform(p)}
              >
                {p === 'other' ? 'In Person / Other' : PLATFORM_LABELS[p]}
              </button>
            ))}
          </div>
        </div>

        {soldPlatform !== 'other' && (
          <label style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 18, fontWeight: 600 }}>
            <input
              type="checkbox"
              style={{ width: 22, height: 22 }}
              checked={alreadyClosed}
              onChange={(e) => setAlreadyClosed(e.target.checked)}
            />
            I already marked it sold on {PLATFORM_LABELS[soldPlatform as Platform]}
          </label>
        )}

        <div className="actions">
          <button className="btn btn-primary" disabled={busy} onClick={confirm}>
            {busy ? 'Saving…' : 'Confirm Sold'}
          </button>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

function PhoneQuickPostModal({
  item,
  settings,
  onClose,
  onUpdated,
  showToast,
}: {
  item: ItemRecord;
  settings: CurbsideSettings;
  onClose: () => void;
  onUpdated: () => Promise<void>;
  showToast: (kind: 'success' | 'error', text: string) => void;
}) {
  const fullDesc = buildFullDescription(item, settings);

  const copy = async (label: string, text: string) => {
    await navigator.clipboard.writeText(text);
    showToast('success', `Copied ${label}!`);
  };

  const shareFromPhone = async () => {
    if (!navigator.share) {
      await copy('full ad text', `${item.title} — ${formatDollars(item.priceCents, item.isFree)}\n\n${fullDesc}`);
      return;
    }
    try {
      await navigator.share({
        title: item.title,
        text: `${item.title} (${formatDollars(item.priceCents, item.isFree)})\n\n${fullDesc}`,
      });
    } catch {
      // User dismissed share sheet.
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true">
      <div className="modal">
        <h2>Post or Copy Details</h2>
        <p className="hint" style={{ marginTop: 0 }}>
          On Windows Chrome, click the <strong>Curbside</strong> extension icon to auto-fill every site in one sweep.
          On iPhone, use the copy buttons below:
        </p>

        <div className="actions" style={{ marginBottom: 16 }}>
          <button className="btn btn-small" onClick={() => copy('Title', item.title)}>
            Copy Title
          </button>
          <button
            className="btn btn-small"
            onClick={() => copy('Price', item.isFree ? '0' : String(Math.round(item.priceCents / 100)))}
          >
            Copy Price
          </button>
          <button className="btn btn-small" onClick={() => copy('Description', fullDesc)}>
            Copy Description
          </button>
          {'share' in navigator && (
            <button className="btn btn-primary btn-small" onClick={shareFromPhone}>
              Share via iPhone
            </button>
          )}
        </div>

        <div className="field">
          <label>Open a Site &amp; Mark Posted</label>
          {item.targetPlatforms.map((platform) => {
            const listing = item.listings.find((l) => l.platform === platform);
            const isLive = listing?.status === 'live';
            return (
              <div
                key={platform}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  padding: '10px 0',
                  borderBottom: '1px solid var(--border)',
                }}
              >
                <strong>
                  {PLATFORM_LABELS[platform]} {isLive ? '✓' : ''}
                </strong>
                <div style={{ display: 'flex', gap: 8 }}>
                  <a
                    className="btn btn-small"
                    href={PLATFORM_CREATE_URLS[platform]}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open ↗
                  </a>
                  {!isLive && (
                    <button
                      className="btn btn-primary btn-small"
                      onClick={async () => {
                        await api.markListingLive(item.id, platform);
                        await onUpdated();
                        showToast('success', `Marked posted on ${PLATFORM_LABELS[platform]}.`);
                      }}
                    >
                      I Posted It
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <button className="btn" style={{ width: '100%' }} onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}

function TakedownModal({
  items,
  onClose,
  onClosedListing,
}: {
  items: ItemRecord[];
  onClose: () => void;
  onClosedListing: () => Promise<void>;
}) {
  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true">
      <div className="modal">
        <h2>Take Down Sold Ads</h2>
        <p className="hint" style={{ marginTop: 0 }}>
          Open each live ad below and mark it sold or delete it, then tap <strong>Taken Down ✓</strong>.
          (Or open the Curbside Chrome Side Panel on Windows to walk through them automatically.)
        </p>
        {items.length === 0 ? (
          <p>All caught up — everything is taken down!</p>
        ) : (
          items.map((item) => (
            <div key={item.id} className="card" style={{ padding: 14 }}>
              <strong>{item.title || 'Sold Item'}</strong>
              {item.listings
                .filter((l) => l.status === 'delist_pending')
                .map((l) => (
                  <div
                    key={l.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      marginTop: 10,
                    }}
                  >
                    <span>{PLATFORM_LABELS[l.platform]}</span>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <a
                        className="btn btn-small"
                        href={l.externalUrl || PLATFORM_MANAGE_URLS[l.platform]}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Open Ad ↗
                      </a>
                      <button
                        className="btn btn-primary btn-small"
                        onClick={async () => {
                          await api.closeListing(item.id, l.platform);
                          await onClosedListing();
                        }}
                      >
                        Taken Down ✓
                      </button>
                    </div>
                  </div>
                ))}
            </div>
          ))
        )}
        <button className="btn" style={{ width: '100%', marginTop: 8 }} onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}

function SetupScreen({
  settings,
  authProvider,
  onSaved,
  onLogout,
}: {
  settings: CurbsideSettings;
  authProvider?: 'local' | 'cloudflare' | 'token';
  onSaved: () => Promise<void>;
  onLogout: () => Promise<void>;
}) {
  const [pickupFooter, setPickupFooter] = useState(settings.pickupFooter);
  const [crossStreets, setCrossStreets] = useState(settings.crossStreets);
  const [defaultPlatforms, setDefaultPlatforms] = useState<Platform[]>(settings.defaultPlatforms);
  const [staleDays, setStaleDays] = useState(String(settings.staleDays));
  const [tokens, setTokens] = useState<ApiTokenInfo[]>([]);
  const [newToken, setNewToken] = useState<string | null>(null);
  const [magicQr, setMagicQr] = useState<string | null>(null);
  const [magicUrl, setMagicUrl] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const loadTokens = useCallback(async () => {
    const res = await api.listTokens();
    setTokens(res.tokens.filter((t) => !t.revokedAt));
  }, []);

  useEffect(() => {
    loadTokens().catch(() => {});
  }, [loadTokens]);

  const toggleDefaultPlatform = (p: Platform) => {
    setDefaultPlatforms((prev) => {
      if (prev.includes(p)) return prev.length === 1 ? prev : prev.filter((x) => x !== p);
      return [...prev, p];
    });
  };

  const saveSettings = async () => {
    setSaving(true);
    try {
      await api.updateSettings({
        pickupFooter,
        crossStreets,
        defaultPlatforms,
        staleDays: Math.max(1, Number(staleDays) || 14),
      });
      await onSaved();
    } finally {
      setSaving(false);
    }
  };

  const generateMagicQr = async () => {
    const res = await api.createMagicLink('/');
    const full = `${window.location.origin}${res.path}`;
    setMagicUrl(full);
    setMagicQr(await QRCode.toDataURL(full, { width: 220, margin: 1 }));
  };

  const generateExtToken = async () => {
    const created = await api.createToken('Windows Chrome Extension');
    setNewToken(created.token);
    await loadTokens();
  };

  return (
    <>
      <div className="card">
        <h2 style={{ marginTop: 0 }}>Listing Defaults (Set Once)</h2>

        <div className="field">
          <label htmlFor="set-streets">Pickup Neighborhood / Cross Streets</label>
          <input
            id="set-streets"
            className="input"
            placeholder="Example: Oak St & Main Ave"
            value={crossStreets}
            onChange={(e) => setCrossStreets(e.target.value)}
          />
          <div className="hint">Never put your exact house number here — just nearby cross streets.</div>
        </div>

        <div className="field">
          <label htmlFor="set-footer">Note Added to Bottom of Every Ad</label>
          <textarea
            id="set-footer"
            className="textarea"
            value={pickupFooter}
            onChange={(e) => setPickupFooter(e.target.value)}
          />
        </div>

        <div className="field">
          <label>Default Sites for New Items</label>
          <div className="chip-grid">
            {PLATFORMS.map((p) => (
              <button
                key={p}
                type="button"
                className={`chip ${defaultPlatforms.includes(p) ? 'selected' : ''}`}
                onClick={() => toggleDefaultPlatform(p)}
              >
                {defaultPlatforms.includes(p) ? '✓ ' : ''}
                {PLATFORM_LABELS[p]}
              </button>
            ))}
          </div>
        </div>

        <div className="field">
          <label htmlFor="set-stale">Suggest a Price Drop After (Days)</label>
          <input
            id="set-stale"
            className="input"
            style={{ maxWidth: 140 }}
            type="number"
            min="1"
            value={staleDays}
            onChange={(e) => setStaleDays(e.target.value)}
          />
        </div>

        <button className="btn btn-primary" disabled={saving} onClick={saveSettings}>
          {saving ? 'Saving…' : 'Save Defaults'}
        </button>
      </div>

      {authProvider !== 'cloudflare' ? (
        <div className="card">
          <h2 style={{ marginTop: 0 }}>Pair Dad&apos;s iPhone (1-Tap QR Sign-In)</h2>
          <p className="hint" style={{ marginTop: 0 }}>
            Generates a single-use 10-minute link so he doesn&apos;t have to type his password on his iPhone. Scan it in Safari, then tap <strong>Share → Add to Home Screen</strong>.
          </p>
          <button className="btn" onClick={generateMagicQr}>
            Generate iPhone Sign-In QR
          </button>
          {magicQr && magicUrl && (
            <div className="qr-box">
              <img src={magicQr} alt="One-time iPhone login QR" />
              <div style={{ flex: 1, minWidth: 200 }}>
                <strong>Scan once within 10 minutes</strong>
                <div className="hint">Link works one time and keeps Safari signed in for 90 days.</div>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="card">
          <h2 style={{ marginTop: 0 }}>Google Sign-In Active</h2>
          <p className="hint" style={{ marginTop: 0, marginBottom: 0 }}>
            Protected by Cloudflare Access. On iPhone, just open <strong>{window.location.origin}</strong> in Safari, tap Sign in with Google, and choose <strong>Share → Add to Home Screen</strong>.
          </p>
        </div>
      )}

      <div className="card">
        <h2 style={{ marginTop: 0 }}>Connect Windows Chrome Extension</h2>
        <p className="hint" style={{ marginTop: 0 }}>
          Hub URL to paste into the Chrome Side Panel: <strong>{window.location.origin}</strong>
          {authProvider === 'cloudflare'
            ? ' (With Google Sign-In, the connection key is optional as long as you are signed in to Curbside in Chrome.)'
            : ''}
        </p>
        <button className="btn btn-primary" onClick={generateExtToken}>
          Create Extension Connection Key
        </button>

        {newToken && (
          <div style={{ marginTop: 14 }}>
            <strong>Copy this key now (it is only shown once):</strong>
            <div className="token-box">{newToken}</div>
            <button
              className="btn btn-small"
              onClick={() => navigator.clipboard.writeText(newToken)}
            >
              Copy Key
            </button>
          </div>
        )}

        {tokens.length > 0 && (
          <div style={{ marginTop: 16 }}>
            <strong>Active Extension Keys</strong>
            {tokens.map((t) => (
              <div
                key={t.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '8px 0',
                  borderBottom: '1px solid var(--border)',
                }}
              >
                <span>
                  {t.label} <span className="hint">({new Date(t.createdAt).toLocaleDateString()})</span>
                </span>
                <button
                  className="btn btn-danger btn-small"
                  onClick={async () => {
                    await api.revokeToken(t.id);
                    await loadTokens();
                  }}
                >
                  Revoke
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="card">
        <button className="btn btn-danger" onClick={onLogout}>
          Sign Out of This Device
        </button>
      </div>
    </>
  );
}
