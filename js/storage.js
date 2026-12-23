/**
 * SCHOLIUM Storage Layer (IndexedDB + localStorage fallback + JSON Export/Import + Optional GitHub Sync)
 */

const DB_NAME = 'scholium_db_v1';
const DB_VERSION = 1;
const SETTINGS_KEY = 'scholium_settings_v1';
const STATS_KEY = 'scholium_stats_v1';
const SEED_VERSION_KEY = 'scholium_seed_version';
const CURRENT_SEED_VERSION = '2026-12-20-v5.5-sync-fix';
const SHUFFLE_KEY = 'scholium_shuffle_orders_v1';

export const DEFAULT_SETTINGS = {
  provider: 'openai', // 'openai' | 'gemini' | 'custom'
  apiKey: '',
  model: 'gpt-4o',
  customEndpoint: '',
  useLocalProxy: false,
  geminiNativePdf: true,
  theme: 'dark', // 'dark' | 'light'
  bilingualLayout: 'stack', // 'stack' | 'split'
  explanationLang: 'both', // 'both' | 'ja' | 'en'
  fontScale: 0, // 0 = auto (1.0 PC / 1.15 iPad+iPhone), or explicit 0.9 | 1.0 | 1.15 | 1.3 | 1.45
  readingDensity: 'standard', // 'standard' | 'focus' (simple, less clutter)
  ttsRate: 0.9,
  ttsVolumeBoost: 2.2, // Web Audio gain multiplier (1.0 - 3.5, default 2.2 = ~+7dB louder)
  ttsVoiceDe: '',
  ttsVoiceKo: '',
  useOpenAITts: false,
  openAITtsModel: 'gpt-4o-mini-tts',
  openAITtsVoice: 'coral',
  openAITtsVoiceDe: 'sage',
  openAITtsVoiceKo: 'coral',
  autoSpeakCard: false,
  // Cross-device Sync (Mac .app <-> iPhone PWA)
  syncProvider: 'none', // 'none' | 'google_drive' | 'github'
  autoSync: true,
  gasSyncUrl: '',
  gasSyncSecret: '',
  githubToken: '',
  githubRepo: '',
  githubBranch: 'main',
  githubSyncPath: 'data/scholium_sync_state.json'
};

function openDB() {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('vocab')) {
        const s = db.createObjectStore('vocab', { keyPath: 'id' });
        s.createIndex('language', 'language', { unique: false });
        s.createIndex('category', 'category', { unique: false });
      }
      if (!db.objectStoreNames.contains('excerpts')) {
        const s = db.createObjectStore('excerpts', { keyPath: 'id' });
        s.createIndex('language', 'language', { unique: false });
      }
      if (!db.objectStoreNames.contains('grammar')) {
        const s = db.createObjectStore('grammar', { keyPath: 'id' });
        s.createIndex('language', 'language', { unique: false });
      }
      if (!db.objectStoreNames.contains('papers')) {
        const s = db.createObjectStore('papers', { keyPath: 'id' });
        s.createIndex('language', 'language', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function getAllFromStore(storeName) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function putManyToStore(storeName, items) {
  if (!items || items.length === 0) return;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    for (const item of items) {
      store.put(item);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function putOneToStore(storeName, item) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(item);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function deleteFromStore(storeName, id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function clearStore(storeName) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export function normalizeVocab(raw, idx = 0) {
  const now = Date.now();
  return {
    id: raw.id || `voc_${now}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
    language: raw.language === 'ko' ? 'ko' : 'de',
    category: raw.category === 'musicology' ? 'musicology' : 'academic',
    term: (raw.term || '').trim(),
    reading: (raw.reading || '').trim(), // DE: article/plural/IPA; KO: Revised Romanization
    hanja: (raw.hanja || '').trim(), // KO: Hanja characters (e.g. 音樂美學)
    morphology: (raw.morphology || '').trim(), // DE: compound/root breakdown; KO: Hanja breakdown
    pos: (raw.pos || '').trim(),
    level: raw.level || 'core', // 'refresher' | 'core' | 'advanced'
    tags: Array.isArray(raw.tags) ? raw.tags.filter(Boolean) : [],
    meaningJa: (raw.meaningJa || '').trim(),
    meaningEn: (raw.meaningEn || '').trim(),
    nuanceJa: (raw.nuanceJa || '').trim(),
    nuanceEn: (raw.nuanceEn || '').trim(),
    example: (raw.example || '').trim(),
    exampleJa: (raw.exampleJa || '').trim(),
    exampleEn: (raw.exampleEn || '').trim(),
    extraExamples: Array.isArray(raw.extraExamples)
      ? raw.extraExamples
          .filter((ex) => ex && (ex.example || '').trim())
          .map((ex, i) => ({
            id: ex.id || `ex_${raw.id || 'v'}_${ex.createdAt || now}_${i}`,
            example: (ex.example || '').trim(),
            exampleJa: (ex.exampleJa || '').trim(),
            exampleEn: (ex.exampleEn || '').trim(),
            createdAt: typeof ex.createdAt === 'number' ? ex.createdAt : now
          }))
      : [],
    paperId: raw.paperId || '',
    sourceType: raw.sourceType || 'seed', // 'seed' | 'pdf' | 'manual'
    // SRS fields
    mastery: typeof raw.mastery === 'number' ? raw.mastery : 0, // 0=new, 1=learning, 2=familiar, 3=mastered
    intervalDays: typeof raw.intervalDays === 'number' ? raw.intervalDays : 0,
    easeFactor: typeof raw.easeFactor === 'number' ? raw.easeFactor : 2.5,
    reps: typeof raw.reps === 'number' ? raw.reps : 0,
    nextReviewAt: typeof raw.nextReviewAt === 'number' ? raw.nextReviewAt : 0,
    lastReviewedAt: typeof raw.lastReviewedAt === 'number' ? raw.lastReviewedAt : 0,
    favorite: Boolean(raw.favorite),
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now - idx,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : (typeof raw.lastReviewedAt === 'number' ? raw.lastReviewedAt : 0)
  };
}

export function normalizeExcerpt(raw, idx = 0) {
  const now = Date.now();
  return {
    id: raw.id || `exc_${now}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
    language: raw.language === 'ko' ? 'ko' : 'de',
    paperId: raw.paperId || '',
    title: (raw.title || '').trim(),
    titleJa: (raw.titleJa || '').trim(),
    titleEn: (raw.titleEn || '').trim(),
    author: (raw.author || '').trim(),
    year: String(raw.year || '').trim(),
    journal: (raw.journal || '').trim(),
    url: (raw.url || '').trim(),
    discipline: (raw.discipline || '').trim(),
    difficulty: raw.difficulty || 'intermediate', // 'foundation' | 'intermediate' | 'advanced'
    overviewJa: (raw.overviewJa || '').trim(),
    overviewEn: (raw.overviewEn || '').trim(),
    sentences: Array.isArray(raw.sentences) ? raw.sentences : [],
    sourceType: raw.sourceType || 'seed',
    readCount: typeof raw.readCount === 'number' ? raw.readCount : 0,
    bookmarked: Boolean(raw.bookmarked),
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now - idx
  };
}

export function normalizeGrammar(raw, idx = 0) {
  return {
    id: raw.id || `grm_${Date.now()}_${idx}`,
    language: raw.language === 'ko' ? 'ko' : 'de',
    order: typeof raw.order === 'number' ? raw.order : idx + 1,
    level: raw.level || 'refresher', // 'refresher' | 'essential' | 'academic'
    title: (raw.title || '').trim(),
    titleJa: (raw.titleJa || '').trim(),
    titleEn: (raw.titleEn || '').trim(),
    summaryJa: (raw.summaryJa || '').trim(),
    summaryEn: (raw.summaryEn || '').trim(),
    keyTipJa: (raw.keyTipJa || '').trim(),
    keyTipEn: (raw.keyTipEn || '').trim(),
    tables: Array.isArray(raw.tables) ? raw.tables : [],
    examples: Array.isArray(raw.examples) ? raw.examples : [],
    drills: Array.isArray(raw.drills) ? raw.drills : [],
    paperId: raw.paperId || '',
    sourceType: raw.sourceType || 'seed',
    completed: Boolean(raw.completed)
  };
}

export function normalizePaper(raw, idx = 0) {
  return {
    id: raw.id || `pap_${Date.now()}_${idx}`,
    language: raw.language === 'ko' ? 'ko' : 'de',
    title: (raw.title || '').trim(),
    titleJa: (raw.titleJa || '').trim(),
    titleEn: (raw.titleEn || '').trim(),
    author: (raw.author || '').trim(),
    year: String(raw.year || '').trim(),
    journal: (raw.journal || '').trim(),
    url: (raw.url || '').trim(),
    discipline: (raw.discipline || '').trim(),
    summaryJa: (raw.summaryJa || '').trim(),
    summaryEn: (raw.summaryEn || '').trim(),
    sourceType: raw.sourceType || 'seed',
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now() - idx
  };
}

export async function loadAllData() {
  try {
    const [vocab, excerpts, grammar, papers] = await Promise.all([
      getAllFromStore('vocab'),
      getAllFromStore('excerpts'),
      getAllFromStore('grammar'),
      getAllFromStore('papers')
    ]);
    const savedSeedVersion = localStorage.getItem(SEED_VERSION_KEY);
    if (vocab.length > 0 && excerpts.length > 0 && grammar.length > 0 && savedSeedVersion === CURRENT_SEED_VERSION) {
      return {
        vocab: vocab.map(normalizeVocab),
        excerpts: excerpts.map(normalizeExcerpt),
        grammar: grammar.map(normalizeGrammar).sort((a, b) => a.order - b.order),
        papers: papers.map(normalizePaper)
      };
    }
    return await seedDatabase(vocab.length > 0);
  } catch (err) {
    console.warn('IndexedDB unavailable, loading seed directly:', err);
    return await fetchSeedBundles();
  }
}

async function fetchSeedBundles() {
  const ts = Date.now();
  const [deRes, koRes, gDeRes, gKoRes] = await Promise.all([
    fetch(`./data/seed_de.json?t=${ts}`, { cache: 'no-store' }),
    fetch(`./data/seed_ko.json?t=${ts}`, { cache: 'no-store' }),
    fetch(`./data/grammar_de.json?t=${ts}`, { cache: 'no-store' }),
    fetch(`./data/grammar_ko.json?t=${ts}`, { cache: 'no-store' })
  ]);
  if (!deRes.ok || !koRes.ok || !gDeRes.ok || !gKoRes.ok) {
    throw new Error('初期モジュールデータの読み込みに失敗しました。');
  }
  const [deData, koData, gDeData, gKoData] = await Promise.all([
    deRes.json(),
    koRes.json(),
    gDeRes.json(),
    gKoRes.json()
  ]);

  const papers = [...(deData.papers || []), ...(koData.papers || [])].map(normalizePaper);
  const excerpts = [...(deData.excerpts || []), ...(koData.excerpts || [])].map(normalizeExcerpt);
  const vocab = [...(deData.vocab || []), ...(koData.vocab || [])].map(normalizeVocab);
  const grammar = [...(gDeData.modules || []), ...(gKoData.modules || [])]
    .map(normalizeGrammar)
    .sort((a, b) => a.order - b.order);

  return { vocab, excerpts, grammar, papers };
}

export async function seedDatabase(preserveUserItems = false) {
  const seed = await fetchSeedBundles();
  let existingVocab = [];
  let existingExcerpts = [];
  let existingGrammar = [];
  let existingPapers = [];

  if (preserveUserItems) {
    try {
      [existingVocab, existingExcerpts, existingGrammar, existingPapers] = await Promise.all([
        getAllFromStore('vocab'),
        getAllFromStore('excerpts'),
        getAllFromStore('grammar'),
        getAllFromStore('papers')
      ]);
    } catch {
      // ignore
    }
  }

  const mergeById = (seedList, existingList) => {
    const map = new Map();
    for (const item of seedList) map.set(item.id, item);
    for (const item of existingList) {
      if (item.sourceType !== 'seed' || map.has(item.id)) {
        // Keep SRS progress, extra AI examples, updatedAt & user-added items
        const base = map.get(item.id);
        if (!base) {
          map.set(item.id, item);
        } else {
          let extraExamples = Array.isArray(item.extraExamples) ? [...item.extraExamples] : [];
          // Rescue legacy overwritten example from earlier versions into extraExamples!
          const oldEx = (item.example || '').trim();
          const baseEx = (base.example || '').trim();
          if (oldEx && baseEx && oldEx !== baseEx && !extraExamples.some((e) => e.example === oldEx)) {
            extraExamples.push({
              id: `ex_rescued_${item.id}_${item.updatedAt || Date.now()}`,
              example: oldEx,
              exampleJa: (item.exampleJa || '').trim(),
              exampleEn: (item.exampleEn || '').trim(),
              createdAt: item.updatedAt || Date.now()
            });
          }
          map.set(item.id, {
            ...base,
            mastery: item.mastery,
            reps: item.reps,
            intervalDays: item.intervalDays,
            easeFactor: item.easeFactor,
            nextReviewAt: item.nextReviewAt,
            lastReviewedAt: item.lastReviewedAt,
            favorite: item.favorite,
            completed: item.completed,
            readCount: item.readCount,
            bookmarked: item.bookmarked,
            ...(Array.isArray(base.extraExamples) || extraExamples.length ? { extraExamples } : {}),
            updatedAt: item.updatedAt || item.lastReviewedAt || (extraExamples.length ? Date.now() : 0)
          });
        }
      }
    }
    return Array.from(map.values());
  };

  const vocab = mergeById(seed.vocab, existingVocab);
  const excerpts = mergeById(seed.excerpts, existingExcerpts);
  const grammar = mergeById(seed.grammar, existingGrammar).sort((a, b) => a.order - b.order);
  const papers = mergeById(seed.papers, existingPapers);

  try {
    await Promise.all([
      putManyToStore('vocab', vocab),
      putManyToStore('excerpts', excerpts),
      putManyToStore('grammar', grammar),
      putManyToStore('papers', papers)
    ]);
    localStorage.setItem(SEED_VERSION_KEY, CURRENT_SEED_VERSION);
  } catch (err) {
    console.warn('Could not persist seed to IndexedDB:', err);
  }

  return { vocab, excerpts, grammar, papers };
}

export async function saveVocabItem(item) {
  const normalized = normalizeVocab({ ...item, updatedAt: Date.now() });
  await putOneToStore('vocab', normalized);
  return normalized;
}

export async function saveManyVocab(items) {
  const now = Date.now();
  const normalized = items.map((it, idx) => normalizeVocab({ ...it, updatedAt: it.updatedAt || now }, idx));
  await putManyToStore('vocab', normalized);
  return normalized;
}

export async function deleteVocabItem(id) {
  await deleteFromStore('vocab', id);
}

export async function saveExcerptItem(item) {
  const normalized = normalizeExcerpt({ ...item, updatedAt: Date.now() });
  await putOneToStore('excerpts', normalized);
  return normalized;
}

export async function deleteExcerptItem(id) {
  await deleteFromStore('excerpts', id);
}

export async function saveGrammarItem(item) {
  const normalized = normalizeGrammar({ ...item, updatedAt: Date.now() });
  await putOneToStore('grammar', normalized);
  return normalized;
}

export async function savePaperItem(item) {
  const normalized = normalizePaper({ ...item, updatedAt: Date.now() });
  await putOneToStore('papers', normalized);
  return normalized;
}

export async function persistSyncedState({ vocab, excerpts, grammar, papers, stats }) {
  await Promise.all([
    clearStore('vocab'),
    clearStore('excerpts'),
    clearStore('grammar'),
    clearStore('papers')
  ]);
  await Promise.all([
    putManyToStore('vocab', (vocab || []).map(normalizeVocab)),
    putManyToStore('excerpts', (excerpts || []).map(normalizeExcerpt)),
    putManyToStore('grammar', (grammar || []).map(normalizeGrammar)),
    putManyToStore('papers', (papers || []).map(normalizePaper))
  ]);
  if (stats && typeof stats === 'object') {
    localStorage.setItem(STATS_KEY, JSON.stringify(stats));
  }
}

export async function resetAllData() {
  await Promise.all([
    clearStore('vocab'),
    clearStore('excerpts'),
    clearStore('grammar'),
    clearStore('papers')
  ]);
  localStorage.removeItem(SEED_VERSION_KEY);
  return await seedDatabase(false);
}

export function loadShuffleOrders() {
  try {
    return JSON.parse(localStorage.getItem(SHUFFLE_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

export function saveShuffleOrders(orders) {
  localStorage.setItem(SHUFFLE_KEY, JSON.stringify(orders || {}));
  return orders || {};
}

export function fisherYatesShuffle(arr) {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function applySavedOrder(items, orderIds) {
  if (!Array.isArray(orderIds) || orderIds.length === 0) return items;
  const rank = new Map();
  orderIds.forEach((id, idx) => rank.set(id, idx));
  return [...items].sort((a, b) => {
    const ra = rank.has(a.id) ? rank.get(a.id) : Number.MAX_SAFE_INTEGER;
    const rb = rank.has(b.id) ? rank.get(b.id) : Number.MAX_SAFE_INTEGER;
    return ra - rb;
  });
}

export function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings) {
  const merged = { ...DEFAULT_SETTINGS, ...settings };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(merged));
  return merged;
}

export function loadStats() {
  const today = new Date().toISOString().slice(0, 10);
  try {
    const raw = localStorage.getItem(STATS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    if (parsed.lastDate !== today) {
      return {
        streak: parsed.lastDate === getYesterday(today) ? (parsed.streak || 0) : 0,
        lastDate: parsed.lastDate || '',
        todayReviews: 0,
        todayDrills: 0,
        totalReviews: parsed.totalReviews || 0
      };
    }
    return parsed;
  } catch {
    return { streak: 0, lastDate: '', todayReviews: 0, todayDrills: 0, totalReviews: 0 };
  }
}

function getYesterday(isoDate) {
  const d = new Date(isoDate + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

export function recordActivity(type = 'review') {
  const today = new Date().toISOString().slice(0, 10);
  const stats = loadStats();
  if (stats.lastDate !== today) {
    stats.streak = stats.lastDate === getYesterday(today) ? (stats.streak || 0) + 1 : 1;
    stats.lastDate = today;
    stats.todayReviews = 0;
    stats.todayDrills = 0;
  }
  if (type === 'drill') {
    stats.todayDrills += 1;
  } else {
    stats.todayReviews += 1;
  }
  stats.totalReviews = (stats.totalReviews || 0) + 1;
  localStorage.setItem(STATS_KEY, JSON.stringify(stats));
  return stats;
}

/**
 * SM-2 spaced repetition calculation (3-grade: 0=Again, 1=Hard, 2=Good)
 */
export function applySrsGrade(card, grade) {
  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  let { reps, intervalDays, easeFactor, mastery } = card;

  if (grade === 0) {
    reps = 0;
    intervalDays = 0;
    easeFactor = Math.max(1.3, (easeFactor || 2.5) - 0.2);
    mastery = 1;
    return {
      ...card,
      reps,
      intervalDays,
      easeFactor,
      mastery,
      lastReviewedAt: now,
      nextReviewAt: now + 10 * 60 * 1000 // 10 min
    };
  }

  if (grade === 1) {
    reps = Math.max(1, (reps || 0) + 1);
    intervalDays = intervalDays ? Math.max(1, Math.round(intervalDays * 1.2)) : 1;
    easeFactor = Math.max(1.3, (easeFactor || 2.5) - 0.1);
    mastery = Math.min(2, Math.max(1, mastery || 1));
    return {
      ...card,
      reps,
      intervalDays,
      easeFactor,
      mastery,
      lastReviewedAt: now,
      nextReviewAt: now + intervalDays * dayMs
    };
  }

  // grade === 2 (Good)
  reps = (reps || 0) + 1;
  if (reps === 1) intervalDays = 1;
  else if (reps === 2) intervalDays = 4;
  else intervalDays = Math.round((intervalDays || 4) * (easeFactor || 2.5));
  easeFactor = Math.min(3.0, (easeFactor || 2.5) + 0.08);
  mastery = reps >= 2 ? 3 : 2;
  return {
    ...card,
    reps,
    intervalDays,
    easeFactor,
    mastery,
    lastReviewedAt: now,
    nextReviewAt: now + intervalDays * dayMs
  };
}

export async function exportFullBackup() {
  const [vocab, excerpts, grammar, papers] = await Promise.all([
    getAllFromStore('vocab'),
    getAllFromStore('excerpts'),
    getAllFromStore('grammar'),
    getAllFromStore('papers')
  ]);
  return {
    app: 'SCHOLIUM',
    version: CURRENT_SEED_VERSION,
    exportedAt: new Date().toISOString(),
    papers,
    excerpts,
    vocab,
    grammar
  };
}

export async function importFullBackup(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('無効なバックアップファイルです。');
  }
  const vocab = (payload.vocab || []).map(normalizeVocab);
  const excerpts = (payload.excerpts || []).map(normalizeExcerpt);
  const grammar = (payload.grammar || []).map(normalizeGrammar);
  const papers = (payload.papers || []).map(normalizePaper);
  await Promise.all([
    putManyToStore('vocab', vocab),
    putManyToStore('excerpts', excerpts),
    putManyToStore('grammar', grammar),
    putManyToStore('papers', papers)
  ]);
  return await loadAllData();
}
