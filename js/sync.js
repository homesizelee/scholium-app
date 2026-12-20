/**
 * SCHOLIUM Conflict-Free 2-Way Sync Engine (Mac Desktop App <-> iPhone/Mobile PWA)
 *
 * Solves cross-device sync issues cleanly:
 * 1. Separate sync payload (user/PDF items + SRS/completion progress + deletion tombstones),
 *    so large seed corpus updates never conflict with personal progress.
 * 2. Field-level merge: SRS reviews pick the latest `lastReviewedAt`, edits pick newer `updatedAt`,
 *    and tombstones propagate deletions cleanly without resurrection.
 * 3. Supports BOTH:
 *    - Google Drive Private Sync (via Google Apps Script Web App using CORS-safe text/plain POST)
 *    - GitHub Private/Public Repo Sync (with automatic 404 init & 409 SHA-conflict retry)
 */

const TOMBSTONES_KEY = 'scholium_tombstones_v1';
const LAST_SYNC_KEY = 'scholium_last_sync_v1';

export function loadTombstones() {
  try {
    return JSON.parse(localStorage.getItem(TOMBSTONES_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

export function saveTombstones(map) {
  localStorage.setItem(TOMBSTONES_KEY, JSON.stringify(map || {}));
}

export function recordTombstone(id) {
  if (!id) return;
  const map = loadTombstones();
  map[id] = Date.now();
  saveTombstones(map);
}

export function getLastSyncInfo() {
  try {
    return JSON.parse(localStorage.getItem(LAST_SYNC_KEY) || 'null');
  } catch {
    return null;
  }
}

function setLastSyncInfo(info) {
  localStorage.setItem(LAST_SYNC_KEY, JSON.stringify(info));
}

function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToUtf8(b64) {
  const binary = atob(String(b64 || '').replace(/\s/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/**
 * Build compact local sync snapshot from current in-memory state
 */
export function buildLocalSyncSnapshot({ vocab, excerpts, grammar, papers, stats, shuffleOrders }) {
  const vocabProgress = {};
  const userVocab = [];
  for (const v of vocab) {
    if (v.sourceType !== 'seed') {
      userVocab.push(v);
    } else if (
      v.reps > 0 ||
      v.mastery > 0 ||
      v.favorite ||
      v.lastReviewedAt > 0 ||
      v.updatedAt > 0 ||
      (Array.isArray(v.extraExamples) && v.extraExamples.length > 0)
    ) {
      vocabProgress[v.id] = {
        mastery: v.mastery || 0,
        intervalDays: v.intervalDays || 0,
        easeFactor: v.easeFactor || 2.5,
        reps: v.reps || 0,
        nextReviewAt: v.nextReviewAt || 0,
        lastReviewedAt: v.lastReviewedAt || 0,
        favorite: Boolean(v.favorite),
        extraExamples: Array.isArray(v.extraExamples) ? v.extraExamples : [],
        updatedAt: v.updatedAt || v.lastReviewedAt || Date.now()
      };
    }
  }

  const grammarProgress = {};
  const userGrammar = [];
  for (const g of grammar) {
    if (g.sourceType !== 'seed') {
      userGrammar.push(g);
    } else if (g.completed || g.updatedAt) {
      grammarProgress[g.id] = {
        completed: Boolean(g.completed),
        updatedAt: g.updatedAt || Date.now()
      };
    }
  }

  const excerptProgress = {};
  const userExcerpts = [];
  for (const e of excerpts) {
    if (e.sourceType !== 'seed') {
      userExcerpts.push(e);
    } else if (e.readCount > 0 || e.bookmarked) {
      excerptProgress[e.id] = {
        readCount: e.readCount || 0,
        bookmarked: Boolean(e.bookmarked),
        updatedAt: e.updatedAt || Date.now()
      };
    }
  }

  const userPapers = papers.filter((p) => p.sourceType !== 'seed');

  return {
    schemaVersion: 2,
    updatedAt: Date.now(),
    vocabProgress,
    grammarProgress,
    excerptProgress,
    userVocab,
    userExcerpts,
    userGrammar,
    userPapers,
    tombstones: loadTombstones(),
    stats: stats || {},
    shuffleOrders: shuffleOrders || {}
  };
}

function mergeExtraExamples(localList, remoteList, tombstones, baseExample = '') {
  const byKey = new Map();
  const normBase = (baseExample || '').trim().toLowerCase();
  const addList = (arr) => {
    for (const ex of arr || []) {
      if (!ex || !(ex.example || '').trim()) continue;
      const id = ex.id || `ex_${ex.createdAt || 0}_${(ex.example || '').slice(0, 20)}`;
      const delAt = tombstones?.[id] || 0;
      const cAt = ex.createdAt || 0;
      if (delAt > cAt) continue;
      const normText = ex.example.trim().toLowerCase();
      if (normBase && normText === normBase) continue;
      const dedupeKey = normText;
      if (!byKey.has(dedupeKey)) {
        byKey.set(dedupeKey, {
          id,
          example: ex.example.trim(),
          exampleJa: (ex.exampleJa || '').trim(),
          exampleEn: (ex.exampleEn || '').trim(),
          createdAt: cAt || Date.now()
        });
      }
    }
  };
  addList(localList);
  addList(remoteList);
  return Array.from(byKey.values()).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

function mergeSrsFields(a, b) {
  const aTime = a.lastReviewedAt || 0;
  const bTime = b.lastReviewedAt || 0;
  const winner = bTime > aTime ? b : aTime > bTime ? a : (b.reps || 0) > (a.reps || 0) ? b : a;
  const newerMeta = (b.updatedAt || 0) > (a.updatedAt || 0) ? b : a;
  return {
    mastery: winner.mastery || 0,
    intervalDays: winner.intervalDays || 0,
    easeFactor: winner.easeFactor || 2.5,
    reps: winner.reps || 0,
    nextReviewAt: winner.nextReviewAt || 0,
    lastReviewedAt: winner.lastReviewedAt || 0,
    favorite: newerMeta.favorite !== undefined ? Boolean(newerMeta.favorite) : Boolean(a.favorite || b.favorite),
    updatedAt: Math.max(a.updatedAt || 0, b.updatedAt || 0, aTime, bTime)
  };
}

function mergeUserCollection(localList, remoteList, tombstones, isVocab = false) {
  const map = new Map();
  for (const item of localList || []) {
    const delAt = tombstones[item.id] || 0;
    const modAt = item.updatedAt || item.createdAt || 0;
    if (delAt > modAt) continue;
    map.set(item.id, { ...item });
  }
  let added = 0;
  let updated = 0;
  for (const r of remoteList || []) {
    const delAt = tombstones[r.id] || 0;
    const rMod = r.updatedAt || r.createdAt || 0;
    if (delAt > rMod) continue;
    const existing = map.get(r.id);
    if (!existing) {
      map.set(r.id, { ...r });
      added += 1;
    } else {
      const lMod = existing.updatedAt || existing.createdAt || 0;
      const base = rMod > lMod ? { ...existing, ...r } : { ...r, ...existing };
      if (isVocab) {
        Object.assign(base, mergeSrsFields(existing, r));
        base.extraExamples = mergeExtraExamples(existing.extraExamples, r.extraExamples, tombstones, base.example);
      }
      base.updatedAt = Math.max(lMod, rMod);
      map.set(r.id, base);
      if (rMod > lMod || (isVocab && (r.lastReviewedAt || 0) > (existing.lastReviewedAt || 0))) {
        updated += 1;
      }
    }
  }
  return { list: Array.from(map.values()), added, updated };
}

/**
 * Merge remote snapshot into full local app state cleanly without data loss
 */
export function mergeSyncIntoLocalState(localState, remoteSnap) {
  const r = remoteSnap || {};
  const mergedTombstones = { ...loadTombstones() };
  for (const [id, ts] of Object.entries(r.tombstones || {})) {
    mergedTombstones[id] = Math.max(mergedTombstones[id] || 0, Number(ts) || 0);
  }
  saveTombstones(mergedTombstones);

  const seedVocab = localState.vocab.filter((v) => v.sourceType === 'seed');
  const localUserVocab = localState.vocab.filter((v) => v.sourceType !== 'seed');
  let progressUpdated = 0;

  const mergedSeedVocab = seedVocab.map((v) => {
    const rp = r.vocabProgress?.[v.id];
    if (!rp) return v;
    const srs = mergeSrsFields(v, rp);
    // Also rescue any legacy remote custom `rp.example` into extraExamples without overwriting seed `v.example`
    const remoteExtras = Array.isArray(rp.extraExamples) ? [...rp.extraExamples] : [];
    const rpEx = (rp.example || '').trim();
    if (rpEx && rpEx !== (v.example || '').trim()) {
      remoteExtras.push({
        id: `ex_legacy_${v.id}_${rp.updatedAt || 0}`,
        example: rpEx,
        exampleJa: (rp.exampleJa || '').trim(),
        exampleEn: (rp.exampleEn || '').trim(),
        createdAt: rp.updatedAt || Date.now()
      });
    }
    const mergedExtras = mergeExtraExamples(v.extraExamples, remoteExtras, mergedTombstones, v.example);
    const extrasChanged =
      mergedExtras.length !== (v.extraExamples || []).length ||
      mergedExtras.some((ex, i) => ex.id !== (v.extraExamples || [])[i]?.id);
    const rNewer = (rp.updatedAt || 0) > (v.updatedAt || 0);
    if ((rp.lastReviewedAt || 0) > (v.lastReviewedAt || 0) || rNewer || extrasChanged) {
      progressUpdated += 1;
    }
    return {
      ...v,
      ...srs,
      extraExamples: mergedExtras
    };
  });

  const userVocabRes = mergeUserCollection(localUserVocab, r.userVocab || [], mergedTombstones, true);

  const seedGrammar = localState.grammar.filter((g) => g.sourceType === 'seed').map((g) => {
    const rp = r.grammarProgress?.[g.id];
    if (!rp) return g;
    const rNewer = (rp.updatedAt || 0) > (g.updatedAt || 0);
    return {
      ...g,
      completed: rNewer ? Boolean(rp.completed) : Boolean(g.completed || rp.completed),
      updatedAt: Math.max(g.updatedAt || 0, rp.updatedAt || 0)
    };
  });
  const userGrammarRes = mergeUserCollection(
    localState.grammar.filter((g) => g.sourceType !== 'seed'),
    r.userGrammar || [],
    mergedTombstones,
    false
  );

  const seedExcerpts = localState.excerpts.filter((e) => e.sourceType === 'seed').map((e) => {
    const rp = r.excerptProgress?.[e.id];
    if (!rp) return e;
    return {
      ...e,
      readCount: Math.max(e.readCount || 0, rp.readCount || 0),
      bookmarked: (rp.updatedAt || 0) > (e.updatedAt || 0) ? Boolean(rp.bookmarked) : Boolean(e.bookmarked),
      updatedAt: Math.max(e.updatedAt || 0, rp.updatedAt || 0)
    };
  });
  const userExcerptsRes = mergeUserCollection(
    localState.excerpts.filter((e) => e.sourceType !== 'seed'),
    r.userExcerpts || [],
    mergedTombstones,
    false
  );

  const seedPapers = localState.papers.filter((p) => p.sourceType === 'seed');
  const userPapersRes = mergeUserCollection(
    localState.papers.filter((p) => p.sourceType !== 'seed'),
    r.userPapers || [],
    mergedTombstones,
    false
  );

  // Merge stats
  const ls = localState.stats || {};
  const rs = r.stats || {};
  const latestDate = [ls.lastDate || '', rs.lastDate || ''].sort().pop() || '';
  const mergedStats = {
    lastDate: latestDate,
    streak: Math.max(ls.streak || 0, rs.streak || 0),
    todayReviews:
      latestDate && ls.lastDate === latestDate && rs.lastDate === latestDate
        ? Math.max(ls.todayReviews || 0, rs.todayReviews || 0)
        : ls.lastDate === latestDate
          ? ls.todayReviews || 0
          : rs.todayReviews || 0,
    todayDrills:
      latestDate && ls.lastDate === latestDate && rs.lastDate === latestDate
        ? Math.max(ls.todayDrills || 0, rs.todayDrills || 0)
        : ls.lastDate === latestDate
          ? ls.todayDrills || 0
          : rs.todayDrills || 0,
    totalReviews: Math.max(ls.totalReviews || 0, rs.totalReviews || 0)
  };

  const nextState = {
    vocab: [...userVocabRes.list, ...mergedSeedVocab],
    excerpts: [...userExcerptsRes.list, ...seedExcerpts],
    grammar: [...seedGrammar, ...userGrammarRes.list].sort((a, b) => (a.order || 0) - (b.order || 0)),
    papers: [...userPapersRes.list, ...seedPapers],
    stats: mergedStats,
    shuffleOrders:
      r.shuffleOrders && Object.keys(r.shuffleOrders).length > 0 && (r.updatedAt || 0) > (localState.shuffleUpdatedAt || 0)
        ? { ...(localState.shuffleOrders || {}), ...r.shuffleOrders }
        : { ...(r.shuffleOrders || {}), ...(localState.shuffleOrders || {}) }
  };

  return {
    nextState,
    summary: {
      addedItems: userVocabRes.added + userExcerptsRes.added + userPapersRes.added + userGrammarRes.added,
      updatedItems: userVocabRes.updated + userExcerptsRes.updated + progressUpdated
    }
  };
}

/* ================= Backend 1: Google Drive (Apps Script Web App) ================= */
async function callGoogleDriveBridge(url, bodyObj) {
  const cleanUrl = (url || '').trim();
  if (!cleanUrl.startsWith('https://script.google.com/')) {
    throw new Error('Google Apps Script の WebアプリURL（https://script.google.com/...）を入力してください。');
  }
  // Use text/plain to avoid CORS preflight with Google Apps Script redirects
  const res = await fetch(cleanUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(bodyObj),
    redirect: 'follow'
  });
  if (!res.ok) {
    throw new Error(`Google Drive同期エラー (HTTP ${res.status})`);
  }
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Google Apps Script から無効な応答が返りました。デプロイ権限（「全員」アクセス）とURLを確認してください。');
  }
  if (!data.ok) {
    throw new Error(`Google Drive同期エラー: ${data.error || '不明なエラー'}`);
  }
  return data;
}

function countSnapshotExtraExamples(snap) {
  if (!snap) return 0;
  let total = 0;
  for (const vp of Object.values(snap.vocabProgress || {})) {
    if (Array.isArray(vp?.extraExamples)) total += vp.extraExamples.length;
  }
  for (const uv of snap.userVocab || []) {
    if (Array.isArray(uv?.extraExamples)) total += uv.extraExamples.length;
  }
  return total;
}

async function syncViaGoogleDrive(localState, settings) {
  const url = settings.gasSyncUrl;
  const secret = (settings.gasSyncSecret || '').trim();
  if (!url) throw new Error('Google Drive 同期URLが未設定です。');

  // 1. Pull remote snapshot
  const pulled = await callGoogleDriveBridge(url, { action: 'pull', secret });
  const remoteSnap = pulled.data || null;
  const remoteExtraExamplesCount = countSnapshotExtraExamples(remoteSnap);

  // 2. Conflict-free merge
  const { nextState, summary } = mergeSyncIntoLocalState(localState, remoteSnap);

  // 3. Push merged snapshot back to Google Drive
  const mergedSnap = buildLocalSyncSnapshot(nextState);
  await callGoogleDriveBridge(url, { action: 'push', secret, data: mergedSnap });

  const info = {
    provider: 'google_drive',
    at: Date.now(),
    ...summary,
    remoteExtraExamplesCount,
    extraExamplesCount: countSnapshotExtraExamples(mergedSnap)
  };
  setLastSyncInfo(info);
  return { nextState, info };
}

/* ================= Backend 2: GitHub Repo Sync (Private or Public) ================= */
async function syncViaGitHub(localState, settings, attempt = 1) {
  const token = (settings.githubToken || '').trim();
  const repo = (settings.githubRepo || '').trim();
  const branch = (settings.githubBranch || 'main').trim();
  const filePath = (settings.githubSyncPath || 'data/scholium_sync_state.json').trim();

  if (!token || !repo) {
    throw new Error('GitHub リポジトリ（例: username/scholium-data）とトークンを設定してください。');
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  const apiUrl = `https://api.github.com/repos/${repo}/contents/${filePath}`;

  // 1. Pull remote snapshot (404 = first sync, initialize cleanly)
  let sha = null;
  let remoteSnap = null;
  const getRes = await fetch(`${apiUrl}?ref=${encodeURIComponent(branch)}&t=${Date.now()}`, {
    headers,
    cache: 'no-store'
  });

  if (getRes.ok) {
    const meta = await getRes.json();
    sha = meta.sha;
    if (meta.content) {
      remoteSnap = JSON.parse(base64ToUtf8(meta.content));
    } else if (meta.download_url) {
      const rawRes = await fetch(meta.download_url, { cache: 'no-store' });
      if (rawRes.ok) remoteSnap = await rawRes.json();
    }
  } else if (getRes.status !== 404) {
    let msg = `HTTP ${getRes.status}`;
    try {
      const j = await getRes.json();
      if (j?.message) msg = j.message;
    } catch {}
    throw new Error(`GitHub読み込みエラー: ${msg}`);
  }

  // 2. Conflict-free merge
  const { nextState, summary } = mergeSyncIntoLocalState(localState, remoteSnap);
  const mergedSnap = buildLocalSyncSnapshot(nextState);
  const payload = {
    message: `Sync SCHOLIUM state (${new Date().toISOString()})`,
    content: utf8ToBase64(JSON.stringify(mergedSnap, null, 2)),
    branch,
    ...(sha ? { sha } : {})
  };

  // 3. Push merged snapshot (retry once on 409 SHA conflict!)
  const putRes = await fetch(apiUrl, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });

  if (putRes.status === 409 && attempt < 3) {
    return await syncViaGitHub(nextState, settings, attempt + 1);
  }

  if (!putRes.ok) {
    let msg = `HTTP ${putRes.status}`;
    try {
      const j = await putRes.json();
      if (j?.message) msg = j.message;
    } catch {}
    throw new Error(`GitHub保存エラー: ${msg}`);
  }

  const info = {
    provider: 'github',
    at: Date.now(),
    ...summary,
    remoteExtraExamplesCount: countSnapshotExtraExamples(remoteSnap),
    extraExamplesCount: countSnapshotExtraExamples(mergedSnap)
  };
  setLastSyncInfo(info);
  return { nextState, info };
}

/* ================= Unified Public API ================= */
export function isSyncConfigured(settings) {
  if (!settings) return false;
  if (settings.syncProvider === 'google_drive') {
    return Boolean((settings.gasSyncUrl || '').trim());
  }
  if (settings.syncProvider === 'github') {
    return Boolean((settings.githubToken || '').trim() && (settings.githubRepo || '').trim());
  }
  return false;
}

export async function runCloudSync(localState, settings) {
  if (settings.syncProvider === 'google_drive') {
    return await syncViaGoogleDrive(localState, settings);
  }
  if (settings.syncProvider === 'github') {
    return await syncViaGitHub(localState, settings);
  }
  throw new Error('同期プロバイダー（Google Drive または GitHub）を設定タブで選択してください。');
}
