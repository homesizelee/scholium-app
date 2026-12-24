import {
  loadAllData,
  loadSettings,
  saveSettings,
  loadStats,
  loadShuffleOrders,
  saveShuffleOrders,
  fisherYatesShuffle,
  applySavedOrder,
  recordActivity,
  applySrsGrade,
  saveVocabItem,
  saveManyVocab,
  deleteVocabItem,
  saveExcerptItem,
  deleteExcerptItem,
  saveGrammarItem,
  savePaperItem,
  persistSyncedState,
  exportFullBackup,
  importFullBackup,
  resetAllData
} from './storage.js';
import {
  isSyncConfigured,
  runCloudSync,
  recordTombstone,
  getLastSyncInfo
} from './sync.js';
import {
  initVoices,
  getVoicesForLang,
  speakText,
  speakSentenceSequence,
  stopSpeaking,
  OPENAI_TTS_MODELS,
  OPENAI_TTS_VOICES,
  isOpenAITtsReady,
  getAudioCacheStats,
  clearAudioCache
} from './audio.js';
import {
  extractPdfPages,
  slicePagesText,
  fileToBase64,
  detectLanguageFromText
} from './pdf.js';
import {
  testApiConnection,
  extractModuleFromPaper,
  generateExtraExample
} from './ai.js';

const APP_VERSION = 'v5.6.1';

/* ================= State ================= */
const state = {
  lang: 'de', // 'de' | 'ko'
  view: 'home', // 'home' | 'vocab' | 'grammar' | 'reader' | 'import' | 'settings'
  vocab: [],
  excerpts: [],
  grammar: [],
  papers: [],
  settings: loadSettings(),
  stats: loadStats(),

  // Vocab view state
  vocabMode: 'browse', // 'browse' | 'srs'
  vocabCategory: 'all', // 'all' | 'musicology' | 'academic' | 'due' | 'favorite'
  vocabPaperFilter: 'all',
  vocabQuery: '',
  srsQueue: [],
  srsIndex: 0,
  srsFlipped: false,

  // Grammar view state
  selectedGrammarId: null,
  grammarLevel: 'all', // 'all' | 'refresher' | 'essential' | 'academic' | 'todo'
  grammarQuery: '',
  grammarTocExpanded: false,
  drillAnswers: {}, // `${moduleId}_${drillIdx}` -> optionIdx

  // Reader view state
  selectedExcerptId: null,
  selectedSentenceIdx: 0,
  readerCleanMode: false,
  readerTopic: 'all',
  readerQuery: '',
  readerListExpanded: false,
  playingSentenceIdx: -1,
  isPlayingPassage: false,

  // Persistent shuffle orders (keyed by `${section}_${lang}`)
  shuffleOrders: loadShuffleOrders(),
  shuffleUpdatedAt: 0,

  // PDF Import view state
  importTab: 'pdf', // 'pdf' | 'text'
  pdfFile: null,
  pdfParsed: null,
  pdfStartPage: 1,
  pdfEndPage: 4,
  importLang: 'auto', // 'auto' | 'de' | 'ko'
  pasteText: '',
  importTitleHint: '',
  importSentenceCount: 5,
  importVocabCount: 10,
  isExtracting: false,
  extractStatus: '',
  extractedPreview: null,
  previewSelectedVocab: new Set(),

  // Sync state
  syncStatus: 'idle', // 'idle' | 'syncing' | 'ok' | 'error'
  hasUnsyncedChanges: false,
  syncPending: false,
  lastSyncAt: getLastSyncInfo()?.at || 0,
  lastSyncExtraCount: getLastSyncInfo()?.extraExamplesCount ?? null,
  lastSyncError: ''
};

/* ================= Helpers ================= */
function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg, duration = 2800) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add('hidden'), duration);
}

function renderBilingual(ja, en, { muted = false, allowSplit = true } = {}) {
  const cls = `bilingual-box ${allowSplit ? 'allow-split' : ''}`;
  const rowCls = muted ? 'bi-row muted' : 'bi-row';
  return `
    <div class="${cls}">
      <div class="${rowCls} bi-row-ja">
        <span class="bi-tag bi-tag-ja">JA</span>
        <span class="bi-text">${esc(ja || '—')}</span>
      </div>
      <div class="${rowCls} bi-row-en">
        <span class="bi-tag bi-tag-en">EN</span>
        <span class="bi-text">${esc(en || '—')}</span>
      </div>
    </div>
  `;
}

function langLabel(lang) {
  return lang === 'ko' ? '한국어 (KO)' : 'Deutsch (DE)';
}

function langBadge(lang) {
  return lang === 'ko'
    ? '<span class="badge badge-ko">KO · 한국어</span>'
    : '<span class="badge badge-de">DE · Deutsch</span>';
}

function isDue(card) {
  return !card.nextReviewAt || card.nextReviewAt <= Date.now();
}

function resolveEffectiveFontScale(settings) {
  const raw = Number(settings?.fontScale || 0);
  if (raw > 0) return raw;
  // Auto: comfortable larger scale on iPad & iPhone, crisp 1.0 on PC desktop
  return window.innerWidth <= 1080 ? 1.15 : 1.0;
}

function applyThemeAndPrefs() {
  document.documentElement.setAttribute('data-theme', state.settings.theme || 'dark');
  document.body.setAttribute('data-lang', state.lang);
  document.body.setAttribute('data-bi-layout', state.settings.bilingualLayout || 'stack');
  const expLang = state.settings.explanationLang || 'both';
  document.body.setAttribute('data-exp-lang', expLang);
  document.querySelectorAll('.exp-lang-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.expLang === expLang);
  });

  // Dynamic font scale + Focus/Simple View density
  const effScale = resolveEffectiveFontScale(state.settings);
  document.documentElement.style.setProperty('--fs-scale', String(effScale));
  const density = state.settings.readingDensity || 'standard';
  document.body.setAttribute('data-density', density);

  const fontBtn = document.getElementById('fontSizeQuickBtn');
  if (fontBtn) {
    const pct = Math.round(effScale * 100);
    fontBtn.textContent = pct === 100 ? 'Aa' : `Aa ${pct}%`;
    fontBtn.classList.toggle('active-pill', pct > 100);
  }
  const densBtn = document.getElementById('densityQuickBtn');
  if (densBtn) {
    densBtn.textContent = density === 'focus' ? '◎ シンプル中' : '◎ 集中';
    densBtn.classList.toggle('active-pill', density === 'focus');
  }

  const isLight = state.settings.theme === 'light';
  const iconD = document.getElementById('themeIconDesktop');
  const labelD = document.getElementById('themeLabelDesktop');
  const btnM = document.getElementById('themeToggleMobile');
  if (iconD) iconD.textContent = isLight ? '☾' : '☀';
  if (labelD) labelD.textContent = isLight ? 'Dark Scholar' : 'Daylight Paper';
  if (btnM) btnM.textContent = isLight ? '☾' : '☀';

  const speedBtn = document.getElementById('speedQuickBtn');
  if (speedBtn) speedBtn.textContent = `${Number(state.settings.ttsRate || 0.9).toFixed(2).replace(/0$/, '')}×`;
  updateSyncButton();
}

function updateSyncButton() {
  const btn = document.getElementById('syncQuickBtn');
  if (!btn) return;
  if (!isSyncConfigured(state.settings)) {
    btn.textContent = '↻ 同期未設定';
    btn.style.opacity = '0.72';
    return;
  }
  btn.style.opacity = '1';
  if (state.syncStatus === 'syncing') {
    btn.textContent = '↻ 同期中…';
  } else if (state.syncStatus === 'error') {
    btn.textContent = '⚠ 同期再試行';
  } else if (state.hasUnsyncedChanges) {
    btn.textContent = '↻ 未同期';
  } else if (state.lastSyncAt) {
    btn.textContent = '✓ 同期済';
  } else {
    btn.textContent = '↻ 同期';
  }
}

let autoSyncTimer = null;
function scheduleAutoSync(immediate = false, { showError = false } = {}) {
  state.hasUnsyncedChanges = true;
  updateSyncButton();
  if (!state.settings.autoSync || !isSyncConfigured(state.settings)) return;
  clearTimeout(autoSyncTimer);
  if (immediate) {
    triggerCloudSync(false, { showError });
    return;
  }
  autoSyncTimer = setTimeout(() => {
    triggerCloudSync(false, { showError });
  }, 800);
}

function getShuffleKey(section, lang = state.lang) {
  return `${section}_${lang}`;
}

function isShuffled(section, lang = state.lang) {
  const arr = state.shuffleOrders?.[getShuffleKey(section, lang)];
  return Array.isArray(arr) && arr.length > 0;
}

function shuffleSection(section, items) {
  const key = getShuffleKey(section);
  const ids = fisherYatesShuffle(items.map((it) => it.id));
  state.shuffleOrders = saveShuffleOrders({ ...state.shuffleOrders, [key]: ids });
  state.shuffleUpdatedAt = Date.now();
  scheduleAutoSync();
  return ids;
}

function resetSectionOrder(section) {
  const key = getShuffleKey(section);
  const next = { ...state.shuffleOrders };
  delete next[key];
  state.shuffleOrders = saveShuffleOrders(next);
  state.shuffleUpdatedAt = Date.now();
  scheduleAutoSync();
}

function orderedForSection(section, items) {
  return applySavedOrder(items, state.shuffleOrders?.[getShuffleKey(section)]);
}

function renderShuffleButtons(section) {
  const active = isShuffled(section);
  return `
    <button class="btn btn-sm ${active ? 'btn-primary' : ''}" data-shuffle-section="${section}" title="順番をシャッフルして次回起動時も保持">
      🔀 ${active ? '再シャッフル' : 'シャッフル'}
    </button>
    ${active ? `<button class="btn btn-sm" data-reset-order="${section}" title="初期の順番に戻す">↺ 元の順</button>` : ''}
  `;
}

async function triggerCloudSync(manual = false, { showError = false } = {}) {
  if (!isSyncConfigured(state.settings)) {
    if (manual) {
      showToast('「設定・同期」タブで Google Drive または GitHub 同期を設定してください', 3800);
      setView('settings');
    }
    return;
  }
  if (state.syncStatus === 'syncing') {
    state.syncPending = true;
    return;
  }
  state.syncStatus = 'syncing';
  state.syncPending = false;
  state.lastSyncError = '';
  updateSyncButton();
  try {
    const { nextState, info } = await runCloudSync(
      {
        vocab: state.vocab,
        excerpts: state.excerpts,
        grammar: state.grammar,
        papers: state.papers,
        stats: state.stats,
        shuffleOrders: state.shuffleOrders,
        shuffleUpdatedAt: state.shuffleUpdatedAt
      },
      state.settings
    );
    state.vocab = nextState.vocab;
    state.excerpts = nextState.excerpts;
    state.grammar = nextState.grammar;
    state.papers = nextState.papers;
    state.stats = nextState.stats;
    // Refresh in-flight SRS flashcard queue objects so synced extraExamples/favorites show immediately
    if (state.srsQueue.length) {
      const byId = new Map(state.vocab.map((v) => [v.id, v]));
      state.srsQueue = state.srsQueue.map((c) => byId.get(c.id) || c);
    }
    if (nextState.shuffleOrders) {
      state.shuffleOrders = saveShuffleOrders(nextState.shuffleOrders);
    }
    await persistSyncedState(nextState);
    state.syncStatus = 'ok';
    state.hasUnsyncedChanges = false;
    state.lastSyncAt = info.at;
    state.lastSyncExtraCount = info.extraExamplesCount ?? null;
    updateSyncButton();
    updateNavChrome();
    if (manual || info.addedItems > 0 || info.updatedItems > 0) {
      const label = info.provider === 'google_drive' ? 'Google Drive' : 'GitHub';
      const exTxt = typeof info.extraExamplesCount === 'number' ? ` · 追加例文 ${info.extraExamplesCount}件` : '';
      showToast(`✓ ${label} 同期完了（新規 ${info.addedItems} / 更新 ${info.updatedItems}${exTxt}）`);
      render();
    } else if (state.view === 'settings') {
      render();
    }
  } catch (err) {
    state.syncStatus = 'error';
    state.lastSyncError = err.message || String(err);
    updateSyncButton();
    if (manual || showError) showToast(err.message, 4800);
    if (state.view === 'settings') render();
  } finally {
    if (state.syncPending) {
      state.syncPending = false;
      setTimeout(() => triggerCloudSync(false, { showError }), 250);
    }
  }
}

function updateNavChrome() {
  document.body.setAttribute('data-lang', state.lang);
  document.querySelectorAll('.lang-btn, .mobile-lang-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.lang === state.lang);
  });
  document.querySelectorAll('.nav-item, .tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === state.view);
  });

  const titles = {
    home: `ホーム · Overview (${langLabel(state.lang)})`,
    vocab: `語彙・暗記 · Lexicon & SRS (${langLabel(state.lang)})`,
    grammar: `文法・活用 · Grammar Lab (${langLabel(state.lang)})`,
    reader: `論文読解 · Annotated Excerpts (${langLabel(state.lang)})`,
    import: 'PDF自動拡張 · PDF → Study Module',
    settings: '設定・同期 · API, Audio & Backup'
  };
  const heading = document.getElementById('viewHeading');
  if (heading) heading.textContent = titles[state.view] || 'SCHOLIUM';

  const sStreak = document.getElementById('statStreak');
  const sToday = document.getElementById('statToday');
  if (sStreak) sStreak.textContent = state.stats.streak || 0;
  if (sToday) sToday.textContent = (state.stats.todayReviews || 0) + (state.stats.todayDrills || 0);
}

function setLang(lang) {
  if (lang !== 'de' && lang !== 'ko') return;
  stopSpeaking();
  state.isPlayingPassage = false;
  state.playingSentenceIdx = -1;
  state.lang = lang;
  state.selectedGrammarId = null;
  state.grammarLevel = 'all';
  state.grammarQuery = '';
  state.grammarTocExpanded = false;
  state.selectedExcerptId = null;
  state.selectedSentenceIdx = 0;
  state.readerTopic = 'all';
  state.readerQuery = '';
  state.readerListExpanded = false;
  state.vocabPaperFilter = 'all';
  if (state.vocabMode === 'srs') buildSrsQueue();
  updateNavChrome();
  render();
}

function setView(view) {
  stopSpeaking();
  state.isPlayingPassage = false;
  state.playingSentenceIdx = -1;
  state.view = view;
  if (view === 'vocab' && state.vocabMode === 'srs') buildSrsQueue();
  updateNavChrome();
  render();
  const container = document.getElementById('viewContainer');
  if (container) container.scrollTop = 0;
}

/* ================= Modal Helpers ================= */
function openModal(html) {
  const backdrop = document.getElementById('modalBackdrop');
  const card = document.getElementById('modalCard');
  if (!backdrop || !card) return;
  card.innerHTML = html;
  backdrop.classList.remove('hidden');
}

function closeModal() {
  const backdrop = document.getElementById('modalBackdrop');
  if (backdrop) backdrop.classList.add('hidden');
}

function openRefresherCheatSheet() {
  const isDe = state.lang === 'de';
  const html = isDe
    ? `
      <div class="section-header" style="margin-bottom:14px;">
        <div>
          <h3 class="section-title">Deutsch 緊急再起動チートシート / Quick Refresher</h3>
          <p class="section-sub">ドイツ語をほぼ忘れた状態から5分で論文読解モードへ戻す最小セット</p>
        </div>
        <button class="icon-btn" id="closeModalBtn">✕</button>
      </div>
      <div class="card-subtle" style="margin-bottom:12px;">
        <div style="font-weight:700;margin-bottom:8px;">1. 特殊文字と発音（クリックで音声確認 / Click to hear）</div>
        <div class="chip-row">
          <button class="speak-btn" data-speak="Ästhetik" data-speak-lang="de">🔊 ä [ɛ] Ästhetik</button>
          <button class="speak-btn" data-speak="Hörkultur" data-speak-lang="de">🔊 ö [ø] Hörkultur</button>
          <button class="speak-btn" data-speak="Aufführung" data-speak-lang="de">🔊 ü [y] Aufführung</button>
          <button class="speak-btn" data-speak="Größe" data-speak-lang="de">🔊 ß [s] Größe</button>
          <button class="speak-btn" data-speak="Musikwissenschaft" data-speak-lang="de">🔊 ei [aɪ] / ie [iː] / ch</button>
        </div>
      </div>
      <div class="card-subtle" style="margin-bottom:12px;">
        <div style="font-weight:700;margin-bottom:8px;">2. 論文読解の鉄則3か条</div>
        ${renderBilingual(
          '①名詞はすべて大文字で始まる（文中の大文字＝名詞の目印）。②動詞の本体（過去分詞・不定詞・分離前綴り）は文末に飛ぶので「2番目＋文末」を同時に見る。③冠詞と名詞の間に長い修飾句が挟まったら（拡張分詞修飾）、日本語と同じ語順でそのまま後ろの名詞へ掛けて訳す。',
          '1) Every noun is capitalized—use capitals as anchors. 2) The core verb often jumps to the clause end (Satzklammer): scan position 2 + the final word together. 3) Extended participial modifiers between article and noun map directly to Japanese pre-nominal modification.'
        )}
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;">
        <button class="btn btn-primary" id="jumpGrammarBtn">文法・活用ラボへ →</button>
      </div>
    `
    : `
      <div class="section-header" style="margin-bottom:14px;">
        <div>
          <h3 class="section-title">한국어 緊急再起動チートシート / Quick Refresher</h3>
          <p class="section-sub">ハングルを忘れた状態から5分で韓国語論文読解へ復帰する最小セット</p>
        </div>
        <button class="icon-btn" id="closeModalBtn">✕</button>
      </div>
      <div class="card-subtle" style="margin-bottom:12px;">
        <div style="font-weight:700;margin-bottom:8px;">1. 子音・母音と基本漢字音（クリックで音声確認 / Click to hear）</div>
        <div class="chip-row">
          <button class="speak-btn" data-speak="음악학" data-speak-lang="ko">🔊 음악학 (音楽学)</button>
          <button class="speak-btn" data-speak="서양음악" data-speak-lang="ko">🔊 서양음악 (西洋音楽)</button>
          <button class="speak-btn" data-speak="전통음악" data-speak-lang="ko">🔊 전통음악 (伝統音楽)</button>
          <button class="speak-btn" data-speak="수용사" data-speak-lang="ko">🔊 수용사 (受容史)</button>
          <button class="speak-btn" data-speak="담론" data-speak-lang="ko">🔊 담론 (言説/談論)</button>
          <button class="speak-btn" data-speak="고찰한다" data-speak-lang="ko">🔊 고찰한다 (考察する)</button>
        </div>
      </div>
      <div class="card-subtle" style="margin-bottom:12px;">
        <div style="font-weight:700;margin-bottom:8px;">2. 日本語話者のための論文読解3大チート</div>
        ${renderBilingual(
          '①語順（SOV）と助詞（은/는＝は、이/가＝が、을/를＝を、의＝の）が日本語とほぼ1対1で対応！②論文語彙の約7割は漢字語なので、本アプリの漢字（Hanja）表示と音を結びつけるだけで記憶が爆速で定着する。③文末は丁寧体ではなく常体（-한다＝する、-된다＝される、-하였다＝した、-되었다＝された）が基本。',
          '1) SOV word order and particles mirror Japanese almost 1:1. 2) Roughly 70% of academic vocabulary is Sino-Korean (Hanja)—use the Hanja tags shown throughout SCHOLIUM as instant bridges. 3) Papers use plain written style (-한다, -된다, -하였다, -되었다), not polite -아요/어요.'
        )}
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;">
        <button class="btn btn-primary" id="jumpGrammarBtn">文法・活用ラボへ →</button>
      </div>
    `;

  openModal(html);
  document.getElementById('closeModalBtn')?.addEventListener('click', closeModal);
  document.getElementById('jumpGrammarBtn')?.addEventListener('click', () => {
    closeModal();
    setView('grammar');
  });
}

function openAddVocabModal() {
  const isKo = state.lang === 'ko';
  openModal(`
    <div class="section-header" style="margin-bottom:14px;">
      <div>
        <h3 class="section-title">語彙カードを手動追加 / Add Vocabulary Card (${langLabel(state.lang)})</h3>
        <p class="section-sub">日本語・英語の同時解説付きで自分の単語帳に追加します</p>
      </div>
      <button class="icon-btn" id="closeModalBtn">✕</button>
    </div>
    <form id="addVocabForm" style="display:flex;flex-direction:column;gap:12px;">
      <div class="form-grid">
        <div class="field">
          <label>見出し語 / Term *</label>
          <input class="input" name="term" required placeholder="${isKo ? '예: 음악미학' : 'z.B. die Klangfarbe'}" />
        </div>
        <div class="field">
          <label>${isKo ? '発音 (RR) / 漢字 (Hanja)' : '性・複数・変化形 / Reading'}</label>
          <input class="input" name="reading" placeholder="${isKo ? 'eumang-mihak' : 'f., Pl. -n'}" />
        </div>
      </div>
      <div class="form-grid">
        <div class="field">
          <label>カテゴリ / Category</label>
          <select class="select" name="category">
            <option value="musicology">音楽学・人文学 (Musicology &amp; Humanities)</option>
            <option value="academic">学術基本語彙 (Academic Core)</option>
          </select>
        </div>
        <div class="field">
          <label>${isKo ? '漢字 (Hanja)' : '複合語分解・語源 / Morphology'}</label>
          <input class="input" name="${isKo ? 'hanja' : 'morphology'}" placeholder="${isKo ? '音樂美學' : 'Klang + Farbe'}" />
        </div>
      </div>
      <div class="form-grid">
        <div class="field">
          <label>日本語の意味 (JA) *</label>
          <input class="input" name="meaningJa" required placeholder="音楽美学" />
        </div>
        <div class="field">
          <label>英語の意味 (EN) *</label>
          <input class="input" name="meaningEn" required placeholder="music aesthetics" />
        </div>
      </div>
      <div class="field">
        <label>例文（原語 / Example Sentence）</label>
        <input class="input" name="example" placeholder="${isKo ? '例文を入力（任意）' : 'Beispielsatz (optional)'}" />
      </div>
      <div class="form-grid">
        <div class="field">
          <label>例文訳 (JA)</label>
          <input class="input" name="exampleJa" />
        </div>
        <div class="field">
          <label>Example Translation (EN)</label>
          <input class="input" name="exampleEn" />
        </div>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:6px;">
        <button type="button" class="btn" id="cancelVocabBtn">キャンセル</button>
        <button type="submit" class="btn btn-primary">保存する / Save</button>
      </div>
    </form>
  `);
  document.getElementById('closeModalBtn')?.addEventListener('click', closeModal);
  document.getElementById('cancelVocabBtn')?.addEventListener('click', closeModal);
  document.getElementById('addVocabForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const saved = await saveVocabItem({
      language: state.lang,
      category: fd.get('category'),
      term: fd.get('term'),
      reading: fd.get('reading'),
      hanja: fd.get('hanja') || '',
      morphology: fd.get('morphology') || '',
      pos: 'Custom',
      tags: ['マイ語彙'],
      meaningJa: fd.get('meaningJa'),
      meaningEn: fd.get('meaningEn'),
      example: fd.get('example') || '',
      exampleJa: fd.get('exampleJa') || '',
      exampleEn: fd.get('exampleEn') || '',
      sourceType: 'manual'
    });
    state.vocab.unshift(saved);
    closeModal();
    showToast(`「${saved.term}」を語彙モジュールに追加しました`);
    scheduleAutoSync();
    render();
  });
}

/* ================= View 1: Home Dashboard ================= */
function renderHome() {
  const langVocab = state.vocab.filter((v) => v.language === state.lang);
  const musicVocab = langVocab.filter((v) => v.category === 'musicology');
  const acadVocab = langVocab.filter((v) => v.category === 'academic');
  const dueCount = langVocab.filter(isDue).length;
  const langGrammar = state.grammar.filter((g) => g.language === state.lang);
  const completedGrammar = langGrammar.filter((g) => g.completed).length;
  const langExcerpts = state.excerpts.filter((e) => e.language === state.lang);
  const langPapers = orderedForSection('papers', state.papers.filter((p) => p.language === state.lang));

  const heroTitle =
    state.lang === 'de'
      ? 'Musikwissenschaft & Geisteswissenschaften — Deutsch'
      : '음악학 · 인문학 학술 독해 — 한국어';
  const heroDescJa =
    state.lang === 'de'
      ? 'ドイツ語音楽学・人文学論文（ZGMTH・Die Musikforschung・ZfM）から構築した読解・語彙・活用モジュール。すべての解説に日本語と英語を同時搭載しています。'
      : '韓国のKCI登載音楽学・人文学論文（《음악학》《한국음악연구》《인문논총》）から構築した読解・漢字語彙・活用モジュール。全解説に日本語・英語を同時搭載しています。';
  const heroDescEn =
    state.lang === 'de'
      ? 'Academic reading, inflection, and musicology lexicon modules built from authentic open-access German scholarship—with simultaneous Japanese & English commentary throughout.'
      : 'Academic reading, conjugation, and Sino-Korean (Hanja) lexicon modules grounded in real KCI Korean musicology & humanities papers—with simultaneous Japanese & English commentary.';

  return `
    <div class="view-inner">
      <section class="hero-banner">
        <div>
          <div class="hero-kicker">${state.lang === 'de' ? 'GERMAN ACADEMIC READING MODULE' : 'KOREAN ACADEMIC READING MODULE'}</div>
          <h1 class="hero-title">${heroTitle}</h1>
          <div style="margin-top:10px;max-width:680px;">
            ${renderBilingual(heroDescJa, heroDescEn, { muted: true, allowSplit: false })}
          </div>
        </div>
        <div class="hero-actions">
          <button class="btn btn-primary" id="homeQuickSrsBtn">⚡ 5分フラッシュカード (${dueCount}件)</button>
          <button class="btn" id="homeRefresherBtn">↺ 忘れた基礎を5分で再起動</button>
          <button class="btn" id="homeOpenImportBtn">✦ PDFから新モジュール追加</button>
        </div>
      </section>

      <section class="grid-4">
        <div class="stat-card" data-jump-view="vocab" data-jump-cat="musicology">
          <span class="stat-card-num">${musicVocab.length}</span>
          <span class="stat-card-label">音楽学・人文学語彙</span>
          <span class="stat-card-sub">Domain Lexicon</span>
        </div>
        <div class="stat-card" data-jump-view="vocab" data-jump-cat="academic">
          <span class="stat-card-num">${acadVocab.length}</span>
          <span class="stat-card-label">学術基本語彙</span>
          <span class="stat-card-sub">Core Academic Vocab · 復習待ち ${dueCount}</span>
        </div>
        <div class="stat-card" data-jump-view="grammar">
          <span class="stat-card-num">${completedGrammar}/${langGrammar.length}</span>
          <span class="stat-card-label">活用・読解文法</span>
          <span class="stat-card-sub">Inflection &amp; Reading Syntax</span>
        </div>
        <div class="stat-card" data-jump-view="reader">
          <span class="stat-card-num">${langExcerpts.length}</span>
          <span class="stat-card-label">解説付き論文抜粋</span>
          <span class="stat-card-sub">Annotated Academic Excerpts</span>
        </div>
      </section>

      <section>
        <div class="section-header" style="margin-bottom:12px;">
          <div>
            <h2 class="section-title">収録論文アーカイブ / Source Papers (${langPapers.length})</h2>
            <p class="section-sub">実在の音楽学・人文学論文（＋アップロードしたPDF）からモジュールを生成・紐付けしています</p>
          </div>
          <div class="chip-row">
            ${renderShuffleButtons('papers')}
            <button class="btn btn-sm" id="homeSwitchLangBtn">
              ${state.lang === 'de' ? '한국어 (KO) モジュールへ切替 →' : 'Deutsch (DE) モジュールへ切替 →'}
            </button>
          </div>
        </div>
        <div class="grid-2">
          ${langPapers
            .map((p) => {
              const linkedExcerpt = state.excerpts.find((e) => e.paperId === p.id);
              const linkedVocabCount = state.vocab.filter((v) => v.paperId === p.id).length;
              return `
                <article class="card paper-card">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                    <div class="chip-row">
                      ${langBadge(p.language)}
                      <span class="badge badge-musicology">${esc(p.discipline || 'Musicology')}</span>
                      ${p.sourceType === 'pdf' ? '<span class="badge badge-sage">PDF拡張</span>' : ''}
                    </div>
                    <button class="speak-btn" data-speak="${esc(p.title)}" data-speak-lang="${p.language}" title="タイトルを音声再生">🔊</button>
                  </div>
                  <h3 class="paper-card-title">${esc(p.title)}</h3>
                  <div class="paper-meta">
                    <span>${esc(p.author)} (${esc(p.year || 'n.d.')})</span>
                    <span>·</span>
                    <span>${esc(p.journal)}</span>
                    ${p.url ? `<a href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">DOI / Link ↗</a>` : ''}
                  </div>
                  ${renderBilingual(p.summaryJa || p.titleJa, p.summaryEn || p.titleEn, { muted: true, allowSplit: false })}
                  <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;">
                    ${
                      linkedExcerpt
                        ? `<button class="btn btn-primary btn-sm" data-open-excerpt="${esc(linkedExcerpt.id)}">¶ 解説付き抜粋を読む</button>`
                        : ''
                    }
                    <button class="btn btn-sm" data-open-paper-vocab="${esc(p.id)}">⊞ 関連語彙 (${linkedVocabCount})</button>
                  </div>
                </article>
              `;
            })
            .join('')}
        </div>
      </section>
    </div>
  `;
}

/* ================= View 2: Vocabulary & SRS Flashcards ================= */
function getFilteredVocab() {
  const q = state.vocabQuery.trim().toLowerCase();
  const base = state.vocab.filter((v) => {
    if (v.language !== state.lang) return false;
    if (state.vocabCategory === 'musicology' && v.category !== 'musicology') return false;
    if (state.vocabCategory === 'academic' && v.category !== 'academic') return false;
    if (state.vocabCategory === 'due' && !isDue(v)) return false;
    if (state.vocabCategory === 'favorite' && !v.favorite) return false;
    if (state.vocabPaperFilter !== 'all' && v.paperId !== state.vocabPaperFilter) return false;
    if (q) {
      const hay = [v.term, v.reading, v.hanja, v.morphology, v.meaningJa, v.meaningEn, v.example, ...(v.tags || [])]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  return orderedForSection('vocab', base);
}

function buildSrsQueue() {
  const pool = getFilteredVocab();
  // Preserve user's saved shuffle order when active; otherwise prioritize due & lower mastery
  const ordered = isShuffled('vocab')
    ? [...pool]
    : [...pool].sort((a, b) => {
        const dueDiff = Number(isDue(b)) - Number(isDue(a));
        if (dueDiff !== 0) return dueDiff;
        return (a.mastery || 0) - (b.mastery || 0);
      });
  state.srsQueue = ordered;
  state.srsIndex = 0;
  state.srsFlipped = false;
}

function renderVocabExamples(v, { stopFlip = false } = {}) {
  const sf = stopFlip ? 'data-stop-flip="1"' : '';
  const extras = Array.isArray(v.extraExamples) ? v.extraExamples : [];
  const total = (v.example ? 1 : 0) + extras.length;
  const blocks = [];

  if (v.example) {
    blocks.push(`
      <div class="vocab-example-box">
        <div class="vocab-example-head">
          <div style="min-width:0;flex:1;">
            ${total > 1 ? `<div style="font-size:10.5px;font-weight:700;color:var(--text-muted);margin-bottom:3px;">例文 1 / ${total}</div>` : ''}
            <span class="vocab-example-text">${esc(v.example)}</span>
          </div>
          <button class="speak-btn" data-speak="${esc(v.example)}" data-speak-lang="${v.language}" ${sf} title="例文を聴く">🔊</button>
        </div>
        ${renderBilingual(v.exampleJa, v.exampleEn, { muted: true, allowSplit: false })}
      </div>
    `);
  }

  extras.forEach((ex, i) => {
    const num = (v.example ? 2 : 1) + i;
    blocks.push(`
      <div class="vocab-example-box" style="border-left:2px solid var(--amber);">
        <div class="vocab-example-head">
          <div style="min-width:0;flex:1;">
            <div style="font-size:10.5px;font-weight:700;color:var(--amber);margin-bottom:3px;">✦ AI追加例文 ${num} / ${total}</div>
            <span class="vocab-example-text">${esc(ex.example)}</span>
          </div>
          <div style="display:flex;gap:4px;flex-shrink:0;">
            <button class="speak-btn" data-speak="${esc(ex.example)}" data-speak-lang="${v.language}" ${sf} title="追加例文を聴く">🔊</button>
            <button class="icon-btn" data-del-extra-ex="${esc(v.id)}::${esc(ex.id)}" ${sf} title="この追加例文を削除" style="padding:3px 7px;font-size:11px;">×</button>
          </div>
        </div>
        ${renderBilingual(ex.exampleJa, ex.exampleEn, { muted: true, allowSplit: false })}
      </div>
    `);
  });

  return blocks.join('');
}

function renderVocab() {
  const filtered = getFilteredVocab();
  const langPapers = state.papers.filter((p) => p.language === state.lang);

  const toolbar = `
    <div class="toolbar-row">
      <div class="chip-row">
        <button class="chip ${state.vocabMode === 'browse' ? 'active' : ''}" data-vmode="browse">一覧・検索 (Browse)</button>
        <button class="chip ${state.vocabMode === 'srs' ? 'active' : ''}" data-vmode="srs">フラッシュカード (SRS暗記)</button>
      </div>
      <div class="chip-row">
        ${renderShuffleButtons('vocab')}
        <button class="btn btn-sm" id="addVocabBtn">＋ 語彙を追加</button>
      </div>
    </div>

    <div class="toolbar-row">
      <div class="chip-row">
        <button class="chip ${state.vocabCategory === 'all' ? 'active' : ''}" data-vcat="all">全件</button>
        <button class="chip ${state.vocabCategory === 'musicology' ? 'active' : ''}" data-vcat="musicology">音楽学・人文学</button>
        <button class="chip ${state.vocabCategory === 'academic' ? 'active' : ''}" data-vcat="academic">学術基本語彙</button>
        <button class="chip ${state.vocabCategory === 'due' ? 'active' : ''}" data-vcat="due">復習優先</button>
        <button class="chip ${state.vocabCategory === 'favorite' ? 'active' : ''}" data-vcat="favorite">★ お気に入り</button>
      </div>
      <div style="display:flex;gap:8px;flex:1;justify-content:flex-end;flex-wrap:wrap;">
        <select class="select" id="vocabPaperSelect" style="width:auto;max-width:240px;padding:7px 10px;font-size:12.5px;">
          <option value="all">すべての収録論文</option>
          ${langPapers
            .map(
              (p) =>
                `<option value="${esc(p.id)}" ${state.vocabPaperFilter === p.id ? 'selected' : ''}>${esc(p.author)} (${esc(p.year)})</option>`
            )
            .join('')}
        </select>
        <div class="search-wrap">
          <input class="input" id="vocabSearchInput" value="${esc(state.vocabQuery)}" placeholder="原語・漢字・日本語・英語で検索…" style="padding:7px 12px;" />
        </div>
      </div>
    </div>
  `;

  if (state.vocabMode === 'srs') {
    const current = state.srsQueue[state.srsIndex];
    if (!current) {
      return `
        <div class="view-inner">
          ${toolbar}
          <div class="card" style="text-align:center;padding:48px 20px;">
            <div style="font-size:28px;margin-bottom:8px;">✓</div>
            <h3>この条件のカードはすべて学習済みです / Session Complete</h3>
            <p class="section-sub">カテゴリを切り替えるか、最初から復習を再開できます。</p>
            <button class="btn btn-primary" id="restartSrsBtn" style="margin-top:14px;">もう一度最初から復習する</button>
          </div>
        </div>
      `;
    }

    return `
      <div class="view-inner">
        ${toolbar}
        <div class="flashcard-stage">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;font-size:12.5px;color:var(--text-muted);">
            <span>カード ${state.srsIndex + 1} / ${state.srsQueue.length}</span>
            <span class="desktop-only-hint">PCショートカット: Space=めくる · 1/2/3=評価 · A=音声</span>
          </div>
          <div class="flashcard-box" id="flashcardBox">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
              <div class="chip-row">
                ${langBadge(current.language)}
                <span class="badge ${current.category === 'musicology' ? 'badge-musicology' : 'badge-academic'}">
                  ${current.category === 'musicology' ? '音楽学・人文学' : '学術基本'}
                </span>
                ${current.pos ? `<span class="badge">${esc(current.pos)}</span>` : ''}
              </div>
              <div style="display:flex;gap:6px;flex-shrink:0;">
                <button class="speak-btn" data-speak="${esc(current.term)}" data-speak-lang="${current.language}" data-stop-flip="1">🔊 発音</button>
                <button class="icon-btn" data-toggle-fav="${esc(current.id)}" data-stop-flip="1">${current.favorite ? '★' : '☆'}</button>
              </div>
            </div>

            ${
              !state.srsFlipped
                ? `
                  <div class="fc-front-center">
                    <div class="fc-term-big">
                      ${esc(current.term)}
                      ${current.hanja ? `<span class="vocab-hanja">(${esc(current.hanja)})</span>` : ''}
                    </div>
                    ${current.reading ? `<div class="vocab-reading">${esc(current.reading)}</div>` : ''}
                    <div class="fc-hint" style="margin-top:18px;">タップまたは Space で日本語・英語の解説を表示 / Tap to reveal JA + EN</div>
                  </div>
                `
                : `
                  <div style="display:flex;flex-direction:column;gap:14px;min-width:0;">
                    <div style="min-width:0;">
                      <div class="vocab-term vocab-term-lg">
                        ${esc(current.term)}
                        ${current.hanja ? `<span class="vocab-hanja">${esc(current.hanja)}</span>` : ''}
                      </div>
                      ${current.reading ? `<div class="vocab-reading">${esc(current.reading)}</div>` : ''}
                    </div>
                    ${current.morphology ? `<div class="vocab-morph ${current.language}">${esc(current.morphology)}</div>` : ''}
                    ${renderBilingual(current.meaningJa, current.meaningEn)}
                    ${
                      current.nuanceJa || current.nuanceEn
                        ? renderBilingual(current.nuanceJa, current.nuanceEn, { muted: true })
                        : ''
                    }
                    ${renderVocabExamples(current, { stopFlip: true })}
                    <div style="display:flex;justify-content:flex-end;">
                      <button class="btn btn-sm" data-ai-example="${esc(current.id)}" data-stop-flip="1" title="元の例文を残したまま別例文を追加">✦ 別例文を追加</button>
                    </div>
                  </div>
                `
            }

            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;font-size:11.5px;color:var(--text-muted);">
              <span>${current.tags?.join(' · ') || ''}</span>
              <span>習熟度: ${['未学習', '学習中', '定着中', '習得済'][current.mastery || 0]}</span>
            </div>
          </div>

          ${
            state.srsFlipped
              ? `
                <div class="srs-controls">
                  <button class="srs-btn srs-again" data-srs-grade="0">まだ <small>Again · 10分後 (1)</small></button>
                  <button class="srs-btn srs-hard" data-srs-grade="1">あやふや <small>Hard · 1日後 (2)</small></button>
                  <button class="srs-btn srs-good" data-srs-grade="2">覚えた <small>Good · 間隔延長 (3)</small></button>
                </div>
              `
              : `<button class="btn btn-primary" id="flipCardBtn" style="padding:13px;">解説を見る（日本語 ＋ English）</button>`
          }
        </div>
      </div>
    `;
  }

  // Browse Mode
  return `
    <div class="view-inner">
      ${toolbar}
      <div style="font-size:12.5px;color:var(--text-muted);">表示中: ${filtered.length} 語 / Showing ${filtered.length} entries</div>
      ${
        filtered.length === 0
          ? `<div class="card" style="text-align:center;padding:40px 20px;color:var(--text-secondary);">該当する語彙が見つかりませんでした。検索語やフィルターを変更してください。</div>`
          : `
            <div class="vocab-grid">
              ${filtered
                .map(
                  (v) => `
                  <article class="vocab-card">
                    <div class="vocab-head">
                      <div>
                        <div class="vocab-term">
                          ${esc(v.term)}
                          ${v.hanja ? `<span class="vocab-hanja">${esc(v.hanja)}</span>` : ''}
                        </div>
                        ${v.reading ? `<div class="vocab-reading">${esc(v.reading)}</div>` : ''}
                      </div>
                      <div style="display:flex;gap:5px;flex-shrink:0;">
                        <button class="speak-btn" data-speak="${esc(v.term)}" data-speak-lang="${v.language}" title="発音を聴く">🔊</button>
                        <button class="icon-btn" data-toggle-fav="${esc(v.id)}" title="お気に入り">${v.favorite ? '★' : '☆'}</button>
                      </div>
                    </div>

                    <div class="chip-row focus-hide">
                      <span class="badge ${v.category === 'musicology' ? 'badge-musicology' : 'badge-academic'}">
                        ${v.category === 'musicology' ? '音楽学・人文学' : '学術基本'}
                      </span>
                      ${v.pos ? `<span class="badge">${esc(v.pos)}</span>` : ''}
                      ${(v.tags || []).slice(0, 2).map((t) => `<span class="badge">${esc(t)}</span>`).join('')}
                      ${v.sourceType === 'pdf' ? '<span class="badge badge-sage">PDF</span>' : ''}
                    </div>

                    ${v.morphology ? `<div class="vocab-morph ${v.language} focus-hide">${esc(v.morphology)}</div>` : ''}

                    ${renderBilingual(v.meaningJa, v.meaningEn, { allowSplit: false })}
                    ${v.nuanceJa || v.nuanceEn ? `<div class="focus-hide">${renderBilingual(v.nuanceJa, v.nuanceEn, { muted: true, allowSplit: false })}</div>` : ''}

                    ${renderVocabExamples(v)}

                    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-top:auto;padding-top:4px;">
                      <span style="font-size:11.5px;color:var(--text-muted);">
                        ${['未学習', '学習中', '定着中', '習得済'][v.mastery || 0]}${(v.extraExamples?.length || 0) > 0 ? ` · 例文${1 + v.extraExamples.length}件` : ''}
                      </span>
                      <div style="display:flex;gap:6px;">
                        <button class="btn btn-sm" data-ai-example="${esc(v.id)}" title="元の例文を残したままAPIで別例文を追加">✦ 別例文を追加</button>
                        ${v.sourceType !== 'seed' ? `<button class="btn btn-sm btn-danger" data-del-vocab="${esc(v.id)}">削除</button>` : ''}
                      </div>
                    </div>
                  </article>
                `
                )
                .join('')}
            </div>
          `
      }
    </div>
  `;
}

/* ================= View 3: Grammar & Inflection Lab ================= */
function getFilteredGrammar() {
  const q = state.grammarQuery.trim().toLowerCase();
  const base = state.grammar.filter((g) => {
    if (g.language !== state.lang) return false;
    if (state.grammarLevel === 'todo' && g.completed) return false;
    if (state.grammarLevel !== 'all' && state.grammarLevel !== 'todo' && g.level !== state.grammarLevel) return false;
    if (q) {
      const hay = [g.title, g.titleJa, g.titleEn, g.summaryJa, g.summaryEn, g.keyTipJa].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  return orderedForSection('grammar', base);
}

function renderGrammar() {
  const allLangModules = state.grammar.filter((g) => g.language === state.lang);
  if (!allLangModules.length) {
    return `<div class="view-inner"><div class="card">文法モジュールがありません。</div></div>`;
  }
  const modules = getFilteredGrammar();
  const activeMod = modules.find((m) => m.id === state.selectedGrammarId) || modules[0] || allLangModules[0];
  state.selectedGrammarId = activeMod.id;
  const activeIdx = modules.findIndex((m) => m.id === activeMod.id);

  const countByLevel = {
    refresher: allLangModules.filter((m) => m.level === 'refresher').length,
    essential: allLangModules.filter((m) => m.level === 'essential').length,
    academic: allLangModules.filter((m) => m.level === 'academic').length,
    todo: allLangModules.filter((m) => !m.completed).length,
    done: allLangModules.filter((m) => m.completed).length
  };
  const pctDone = Math.round((countByLevel.done / allLangModules.length) * 100);

  const levelLabels = {
    refresher: '🛟 基礎・命救い',
    essential: '📘 読解基盤',
    academic: '🎓 論文構文'
  };
  const levelChips = [
    ['all', `すべて (${allLangModules.length})`],
    ['refresher', `🛟 基礎・命救い (${countByLevel.refresher})`],
    ['essential', `📘 読解基盤 (${countByLevel.essential})`],
    ['academic', `🎓 論文構文 (${countByLevel.academic})`],
    ['todo', `未完了 (${countByLevel.todo})`]
  ];
  const drawerOpen = state.grammarTocExpanded || state.grammarQuery.trim().length > 0;

  return `
    <div class="view-inner">
      <div class="section-header">
        <div>
          <h2 class="section-title">活用・読解文法ラボ / Grammar &amp; Inflection (${allLangModules.length} モジュール)</h2>
          <p class="section-sub">基礎の再起動から学術論文構文まで段階的に整理。表の太字セルをタップすると音声を確認できます</p>
        </div>
      </div>

      <section class="picker-shell">
        <div class="picker-top-row">
          <div class="chip-row">
            ${levelChips
              .map(
                ([key, lbl]) =>
                  `<button class="chip ${state.grammarLevel === key ? 'active' : ''}" data-grm-level="${key}">${lbl}</button>`
              )
              .join('')}
          </div>
          <div class="chip-row">
            ${renderShuffleButtons('grammar')}
            <div class="search-wrap" style="min-width:170px;max-width:230px;">
              <input class="input" id="grammarSearchInput" value="${esc(state.grammarQuery)}" placeholder="文法・格・助詞を検索…" style="padding:6px 11px;font-size:12.5px;" />
            </div>
          </div>
        </div>

        <div class="picker-bar">
          <button class="picker-nav-btn" id="prevGrammarBtn" ${activeIdx <= 0 ? 'disabled' : ''}>← 前へ</button>
          <button class="picker-trigger ${drawerOpen ? 'open' : ''}" id="toggleGrammarTocBtn">
            <div class="picker-trigger-main">
              <div class="picker-trigger-meta">
                <span class="picker-counter">${activeIdx >= 0 ? `#${String(activeIdx + 1).padStart(2, '0')} / ${modules.length}` : `${modules.length}件`}</span>
                <span>${levelLabels[activeMod.level] || activeMod.level}</span>
                ${activeMod.completed ? '<span class="badge badge-sage">✓ 習得済み</span>' : ''}
              </div>
              <div class="picker-trigger-title">${esc(activeMod.titleJa || activeMod.title)}</div>
            </div>
            <span class="picker-trigger-caret">${drawerOpen ? '▴ 一覧を閉じる' : `▾ 全${modules.length}件から選ぶ`}</span>
          </button>
          <button class="picker-nav-btn" id="nextGrammarBtn" ${activeIdx < 0 || activeIdx >= modules.length - 1 ? 'disabled' : ''}>次へ →</button>
        </div>

        <div class="picker-progress-row">
          <span>習得進捗 ${countByLevel.done} / ${allLangModules.length} (${pctDone}%)</span>
          <div class="picker-progress-track"><div class="picker-progress-fill" style="width:${pctDone}%;"></div></div>
        </div>

        ${
          drawerOpen
            ? modules.length === 0
              ? `<div style="text-align:center;padding:18px;color:var(--text-secondary);font-size:13px;">条件に一致する文法モジュールが見つかりませんでした。</div>`
              : `
                <div class="picker-drawer">
                  ${modules
                    .map(
                      (m, idx) => `
                      <button class="picker-card ${m.id === activeMod.id ? 'active' : ''}" data-grm-id="${esc(m.id)}">
                        <div class="picker-card-top">
                          <span>#${String(idx + 1).padStart(2, '0')} · ${levelLabels[m.level] || m.level}</span>
                          ${m.completed ? '<span class="badge badge-sage">✓</span>' : ''}
                        </div>
                        <span class="picker-card-title">${esc(m.titleJa || m.title)}</span>
                        <span class="picker-card-sub">${esc(m.titleEn || m.title)}</span>
                      </button>
                    `
                    )
                    .join('')}
                </div>
              `
            : ''
        }
      </section>

      <div class="grammar-layout">
        <section class="grammar-detail">
          <div class="card" style="display:flex;flex-direction:column;gap:14px;">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;">
              <div style="min-width:0;flex:1;">
                <div class="chip-row" style="margin-bottom:6px;">
                  ${langBadge(activeMod.language)}
                  <span class="badge">${levelLabels[activeMod.level] || activeMod.level}</span>
                  ${activeMod.sourceType === 'pdf' ? '<span class="badge badge-sage">PDF抽出</span>' : ''}
                </div>
                <h2 class="grammar-mod-title">${esc(activeMod.title)}</h2>
                <div style="font-size:13.5px;color:var(--text-secondary);margin-top:3px;">${esc(activeMod.titleJa)} / ${esc(activeMod.titleEn)}</div>
              </div>
              <button class="btn btn-sm ${activeMod.completed ? 'btn-primary' : ''}" id="toggleGrammarDoneBtn">
                ${activeMod.completed ? '✓ 習得済み (Completed)' : '○ 学習済みにする'}
              </button>
            </div>

            ${renderBilingual(activeMod.summaryJa, activeMod.summaryEn)}

            ${
              activeMod.keyTipJa || activeMod.keyTipEn
                ? `
                  <div class="tip-callout">
                    <div style="font-size:11.5px;font-weight:700;margin-bottom:6px;">⚡ 読解ショートカット / Scholarly Reading Shortcut</div>
                    ${renderBilingual(activeMod.keyTipJa, activeMod.keyTipEn, { allowSplit: false })}
                  </div>
                `
                : ''
            }
          </div>

          ${(activeMod.tables || [])
            .map(
              (tbl) => `
              <div class="card" style="display:flex;flex-direction:column;gap:10px;">
                <div>
                  <div style="font-weight:700;font-size:15px;">${esc(tbl.titleJa)}</div>
                  <div style="font-size:12.5px;color:var(--text-muted);">${esc(tbl.titleEn)}</div>
                </div>
                <div class="table-scroll">
                  <table class="grammar-table">
                    <thead>
                      <tr>${(tbl.headers || []).map((h) => `<th>${esc(h)}</th>`).join('')}</tr>
                    </thead>
                    <tbody>
                      ${(tbl.rows || [])
                        .map(
                          (row) => `
                          <tr>
                            ${row
                              .map((cell, ci) => {
                                const speakable = (tbl.speakCols || []).includes(ci);
                                if (speakable) {
                                  const cleanSpeak = String(cell).replace(/\([^)]*\)/g, '').replace(/\[[^\]]*\]/g, '').replace(/·/g, '').trim();
                                  return `<td class="speak-cell" data-speak="${esc(cleanSpeak)}" data-speak-lang="${activeMod.language}" title="クリックして発音を聴く">🔊 ${esc(cell)}</td>`;
                                }
                                return `<td>${esc(cell)}</td>`;
                              })
                              .join('')}
                          </tr>
                        `
                        )
                        .join('')}
                    </tbody>
                  </table>
                </div>
              </div>
            `
            )
            .join('')}

          ${
            (activeMod.examples || []).length
              ? `
                <div class="card" style="display:flex;flex-direction:column;gap:12px;">
                  <div style="font-weight:700;font-size:15px;">論文実例 / Academic Examples</div>
                  ${activeMod.examples
                    .map(
                      (ex) => `
                      <div class="vocab-example-box">
                        <div class="vocab-example-head">
                          <div>
                            <div class="vocab-example-text">${esc(ex.text)}</div>
                            ${ex.highlight ? `<div style="font-size:12px;color:var(--amber);margin-top:3px;">注目点 / Focus: ${esc(ex.highlight)}</div>` : ''}
                          </div>
                          <button class="speak-btn" data-speak="${esc(ex.text)}" data-speak-lang="${activeMod.language}">🔊 聴く</button>
                        </div>
                        ${renderBilingual(ex.ja, ex.en, { muted: true })}
                      </div>
                    `
                    )
                    .join('')}
                </div>
              `
              : ''
          }

          ${
            (activeMod.drills || []).length
              ? `
                <div class="card" style="display:flex;flex-direction:column;gap:14px;">
                  <div>
                    <div style="font-weight:700;font-size:15px;">✦ 活用・読解ミニチェック / Interactive Inflection Check</div>
                    <div style="font-size:12.5px;color:var(--text-muted);">実戦形式で活用と構文の見抜き方を即座に確認できます</div>
                  </div>
                  ${activeMod.drills
                    .map((d, dIdx) => {
                      const key = `${activeMod.id}_${dIdx}`;
                      const chosen = state.drillAnswers[key];
                      const answered = typeof chosen === 'number';
                      return `
                        <div class="drill-card">
                          ${renderBilingual(d.promptJa, d.promptEn, { allowSplit: false })}
                          <div class="drill-target">
                            <span>${esc(d.targetText)}</span>
                            <button class="speak-btn" data-speak="${esc(d.targetText)}" data-speak-lang="${activeMod.language}">🔊</button>
                          </div>
                          <div class="drill-options">
                            ${(d.options || [])
                              .map((opt, oIdx) => {
                                let cls = 'drill-opt';
                                if (answered) {
                                  if (opt.correct) cls += ' correct';
                                  else if (chosen === oIdx) cls += ' wrong';
                                }
                                return `
                                  <button class="${cls}" data-drill-key="${esc(key)}" data-drill-opt="${oIdx}">
                                    <span class="bi-only-ja" style="font-size:13.5px;font-weight:600;">${esc(opt.labelJa)}</span>
                                    <span class="bi-only-en" style="font-size:12px;color:var(--text-secondary);">${esc(opt.labelEn)}</span>
                                  </button>
                                `;
                              })
                              .join('')}
                          </div>
                          ${
                            answered
                              ? `
                                <div class="card-subtle">
                                  ${renderBilingual(d.feedbackJa, d.feedbackEn, { allowSplit: false })}
                                </div>
                              `
                              : ''
                          }
                        </div>
                      `;
                    })
                    .join('')}
                </div>
              `
              : ''
          }
        </section>
      </div>
    </div>
  `;
}

/* ================= View 4: Annotated Academic Reader ================= */
function getFilteredExcerpts() {
  const q = state.readerQuery.trim().toLowerCase();
  const base = state.excerpts.filter((e) => {
    if (e.language !== state.lang) return false;
    if (state.readerTopic !== 'all') {
      const hay = `${e.discipline || ''} ${e.author || ''} ${e.title || ''} ${e.titleJa || ''}`.toLowerCase();
      if (state.readerTopic === 'janz' && !hay.includes('janz') && !hay.includes('ヤンツ')) return false;
      if (state.readerTopic === 'neue' && !hay.includes('neue musik') && !hay.includes('現代音楽') && !hay.includes('セリー') && !hay.includes('微分音') && !hay.includes('電子')) return false;
      if (state.readerTopic === 'global' && !hay.includes('global') && !hay.includes('transkult') && !hay.includes('グローバル') && !hay.includes('sound') && !hay.includes('植民')) return false;
      if (state.readerTopic === 'western_ko' && !hay.includes('양악') && !hay.includes('서양음악') && !hay.includes('방송') && !hay.includes('오페라') && !hay.includes('현대음악') && !hay.includes('수용')) return false;
      if (state.readerTopic === 'gugak_ko' && !hay.includes('국악') && !hay.includes('산조') && !hay.includes('판소리') && !hay.includes('창극') && !hay.includes('가야금') && !hay.includes('전통')) return false;
      if (state.readerTopic === 'pdf' && e.sourceType !== 'pdf') return false;
    }
    if (q) {
      const textHay = [e.title, e.titleJa, e.titleEn, e.author, e.discipline, ...(e.sentences || []).map((s) => s.text)].join(' ').toLowerCase();
      if (!textHay.includes(q)) return false;
    }
    return true;
  });
  return orderedForSection('excerpts', base);
}

function renderReader() {
  const allLangExcerpts = state.excerpts.filter((e) => e.language === state.lang);
  const list = getFilteredExcerpts();
  if (!allLangExcerpts.length) {
    return `<div class="view-inner"><div class="card">この言語の論文抜粋はまだありません。「PDF自動拡張」から追加できます。</div></div>`;
  }
  const active = list.find((e) => e.id === state.selectedExcerptId) || list[0] || allLangExcerpts[0];
  state.selectedExcerptId = active.id;
  const activeIdx = list.findIndex((e) => e.id === active.id);
  const sentences = active.sentences || [];
  if (state.selectedSentenceIdx >= sentences.length) state.selectedSentenceIdx = 0;
  const currentSentence = sentences[state.selectedSentenceIdx] || sentences[0];

  const topicChips =
    state.lang === 'de'
      ? [
          ['all', `全件 (${allLangExcerpts.length})`],
          ['janz', 'Tobias Janz'],
          ['neue', '現代音楽 (Neue Musik)'],
          ['global', 'グローバル音楽史'],
          ['pdf', 'PDF追加分']
        ]
      : [
          ['all', `全件 (${allLangExcerpts.length})`],
          ['western_ko', '20世紀洋楽受容・現代音楽'],
          ['gugak_ko', '国楽・創作国楽'],
          ['pdf', 'PDF追加分']
        ];
  const drawerOpen = state.readerListExpanded || state.readerQuery.trim().length > 0;

  return `
    <div class="view-inner">
      <section class="picker-shell">
        <div class="picker-top-row">
          <div class="chip-row">
            ${topicChips
              .map(
                ([key, lbl]) =>
                  `<button class="chip ${state.readerTopic === key ? 'active' : ''}" data-reader-topic="${key}">${lbl}</button>`
              )
              .join('')}
          </div>
          <div class="chip-row">
            ${renderShuffleButtons('excerpts')}
            <div class="search-wrap" style="min-width:170px;max-width:240px;">
              <input class="input" id="readerSearchInput" value="${esc(state.readerQuery)}" placeholder="著者・主題・本文を検索…" style="padding:6px 11px;font-size:12.5px;" />
            </div>
          </div>
        </div>

        <div class="picker-bar">
          <button class="picker-nav-btn" id="prevExcerptBtn" ${activeIdx <= 0 ? 'disabled' : ''}>← 前の抜粋</button>
          <button class="picker-trigger ${drawerOpen ? 'open' : ''}" id="toggleReaderListBtn">
            <div class="picker-trigger-main">
              <div class="picker-trigger-meta">
                <span class="picker-counter">${activeIdx >= 0 ? `#${String(activeIdx + 1).padStart(2, '0')} / ${list.length}` : `${list.length}件`}</span>
                <span>${esc(active.author)} (${esc(active.year || '—')}) · ${sentences.length}文</span>
                ${active.sourceType === 'pdf' ? '<span class="badge badge-sage">PDF</span>' : ''}
              </div>
              <div class="picker-trigger-title">${esc(active.titleJa || active.title)}</div>
            </div>
            <span class="picker-trigger-caret">${drawerOpen ? '▴ 一覧を閉じる' : `▾ 全${list.length}件から選ぶ`}</span>
          </button>
          <button class="picker-nav-btn" id="nextExcerptBtn" ${activeIdx < 0 || activeIdx >= list.length - 1 ? 'disabled' : ''}>次の抜粋 →</button>
        </div>

        ${
          drawerOpen
            ? list.length === 0
              ? `<div style="text-align:center;padding:18px;color:var(--text-secondary);font-size:13px;">条件に一致する論文抜粋が見つかりませんでした。</div>`
              : `
                <div class="picker-drawer">
                  ${list
                    .map(
                      (ex, idx) => `
                      <button class="picker-card ${ex.id === active.id ? 'active' : ''}" data-exc-id="${esc(ex.id)}">
                        <div class="picker-card-top">
                          <span>#${String(idx + 1).padStart(2, '0')} · ${esc(ex.author)} (${esc(ex.year || '—')})</span>
                          <span>${ex.sentences?.length || 0}文 ${ex.sourceType === 'pdf' ? '· PDF' : ''}</span>
                        </div>
                        <span class="picker-card-title">${esc(ex.titleJa || ex.title)}</span>
                        <span class="picker-card-sub">${esc(ex.discipline || ex.journal || '')}</span>
                      </button>
                    `
                    )
                    .join('')}
                </div>
              `
            : ''
        }
      </section>

      <section class="card" style="display:flex;flex-direction:column;gap:12px;">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;">
          <div>
            <div class="chip-row focus-hide" style="margin-bottom:6px;">
              ${langBadge(active.language)}
              <span class="badge badge-musicology">${esc(active.discipline || 'Musicology')}</span>
              <span class="badge">${esc(active.difficulty)}</span>
              ${active.sourceType === 'pdf' ? '<span class="badge badge-sage">PDF拡張モジュール</span>' : ''}
            </div>
            <h2 style="margin:0;font-family:var(--font-serif);font-size:calc(20px * var(--fs-scale));line-height:1.38;">${esc(active.title)}</h2>
            <div class="paper-meta focus-hide" style="margin-top:5px;">
              <span>${esc(active.author)} (${esc(active.year || 'n.d.')})</span>
              <span>·</span>
              <span>${esc(active.journal)}</span>
              ${active.url ? `<a href="${esc(active.url)}" target="_blank" rel="noopener noreferrer">原論文 DOI / Link ↗</a>` : ''}
            </div>
          </div>
          <div class="chip-row">
            <button class="btn btn-primary btn-sm" id="playPassageBtn">
              ${state.isPlayingPassage ? '■ 音声を停止' : '▶ 全文を音声再生'}
            </button>
            <button class="btn btn-sm" id="toggleCleanModeBtn">
              ${state.readerCleanMode ? '訳・解説を表示中 → 隠す' : '自力読解モード（下訳を隠す）'}
            </button>
            ${active.sourceType !== 'seed' ? `<button class="btn btn-sm btn-danger" id="deleteExcerptBtn">削除</button>` : ''}
          </div>
        </div>
        <div class="focus-hide">${renderBilingual(active.overviewJa, active.overviewEn, { muted: true })}</div>
      </section>

      <div class="reader-split">
        <!-- Left: Interactive Sentences -->
        <section class="card passage-card">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">
            <strong style="font-size:14px;">原典抜粋 / Original Excerpt（文をタップして右の詳細解説を表示）</strong>
            <span style="font-size:12px;color:var(--text-muted);">${sentences.length} sentences</span>
          </div>

          ${sentences
            .map((s, idx) => {
              const isSelected = idx === state.selectedSentenceIdx;
              const isPlaying = idx === state.playingSentenceIdx;
              return `
                <div class="sentence-block ${isSelected ? 'active' : ''} ${isPlaying ? 'playing' : ''}" data-sent-idx="${idx}">
                  <div class="sentence-top">
                    <span class="sentence-num">SENTENCE ${String(idx + 1).padStart(2, '0')}</span>
                    <button class="speak-btn ${isPlaying ? 'speaking' : ''}" data-speak="${esc(s.text)}" data-speak-lang="${active.language}" data-stop-select="1">
                      ${isPlaying ? '🔊 再生中' : '🔊 聴く'}
                    </button>
                  </div>
                  <div class="sentence-original">${esc(s.text)}</div>
                  ${
                    !state.readerCleanMode
                      ? `<div class="sentence-inline-trans">
                           <div class="bi-only-ja">${esc(s.translationJa)}</div>
                           <div class="bi-only-en sentence-inline-en">${esc(s.translationEn)}</div>
                         </div>`
                      : ''
                  }
                </div>
              `;
            })
            .join('')}
        </section>

        <!-- Right: Deep Scholium Panel (Simultaneous JA + EN) -->
        <aside class="scholium-panel">
          ${
            currentSentence
              ? `
                <div class="card" style="display:flex;flex-direction:column;gap:14px;">
                  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
                    <span class="badge ${active.language === 'ko' ? 'badge-ko' : 'badge-de'}">SCHOLIUM · 文 ${state.selectedSentenceIdx + 1} / ${sentences.length}</span>
                    <div style="display:flex;gap:6px;">
                      <button class="icon-btn" id="prevSentBtn" ${state.selectedSentenceIdx === 0 ? 'disabled' : ''}>←</button>
                      <button class="icon-btn" id="nextSentBtn" ${state.selectedSentenceIdx >= sentences.length - 1 ? 'disabled' : ''}>→</button>
                      <button class="speak-btn" data-speak="${esc(currentSentence.text)}" data-speak-lang="${active.language}">🔊 再生</button>
                    </div>
                  </div>

                  <div>
                    <div style="font-size:11.5px;font-weight:700;color:var(--text-muted);margin-bottom:6px;">学術対訳 / Scholarly Translation (JA + EN)</div>
                    ${renderBilingual(currentSentence.translationJa, currentSentence.translationEn, { allowSplit: false })}
                  </div>

                  <div class="card-subtle">
                    <div style="font-size:11.5px;font-weight:700;color:var(--text-muted);margin-bottom:7px;">§ 構文・活用の解剖 / Syntactic &amp; Inflectional Breakdown</div>
                    ${renderBilingual(currentSentence.structureJa, currentSentence.structureEn, { allowSplit: false })}
                  </div>

                  ${
                    currentSentence.noteJa || currentSentence.noteEn
                      ? `
                        <div class="tip-callout">
                          <div style="font-size:11.5px;font-weight:700;margin-bottom:6px;">♪ 音楽学・人文学ノート / Musicological &amp; Humanities Context</div>
                          ${renderBilingual(currentSentence.noteJa, currentSentence.noteEn, { allowSplit: false })}
                        </div>
                      `
                      : ''
                  }

                  ${
                    (currentSentence.glosses || []).length
                      ? `
                        <div>
                          <div style="font-size:11.5px;font-weight:700;color:var(--text-muted);margin-bottom:8px;">語注・語彙抽出 / Key Glosses（ワンタップで単語帳に追加）</div>
                          <div class="gloss-grid">
                            ${currentSentence.glosses
                              .map(
                                (g, gIdx) => `
                                <div class="gloss-item">
                                  <div class="gloss-item-top">
                                    <div>
                                      <span class="gloss-surface">${esc(g.surface)}</span>
                                      <span class="gloss-meta"> → ${esc(g.lemma)} · ${esc(g.meta || '')}</span>
                                    </div>
                                    <div style="display:flex;gap:5px;">
                                      <button class="speak-btn" data-speak="${esc(g.lemma || g.surface)}" data-speak-lang="${active.language}">🔊</button>
                                      <button class="btn btn-sm" data-save-gloss="${gIdx}">＋ 単語帳へ</button>
                                    </div>
                                  </div>
                                  ${renderBilingual(g.meaningJa, g.meaningEn, { muted: true, allowSplit: false })}
                                </div>
                              `
                              )
                              .join('')}
                          </div>
                        </div>
                      `
                      : ''
                  }
                </div>
              `
              : ''
          }
        </aside>
      </div>
    </div>
  `;
}

/* ================= View 5: PDF Import & AI Extractor ================= */
function renderImport() {
  const hasKey = Boolean((state.settings.apiKey || '').trim());
  const isGemini = state.settings.provider === 'gemini';

  return `
    <div class="view-inner">
      <div class="section-header">
        <div>
          <h2 class="section-title">PDF論文からの自動抽出・モジュール生成 / PDF → Study Module</h2>
          <p class="section-sub">1つの論文PDFをアップロードすると、API経由で「解説付き抜粋」「音楽学・学術語彙」「文法ポイント」を日英同時解説付きで自動生成します</p>
        </div>
        <button class="btn btn-sm" id="importGoSettingsBtn">
          ${hasKey ? `✓ API接続設定済 (${esc(state.settings.provider)} / ${esc(state.settings.model)})` : '⚠ まずAPIキーを設定する →'}
        </button>
      </div>

      <div class="card" style="display:flex;flex-direction:column;gap:16px;">
        <div class="chip-row">
          <button class="chip ${state.importTab === 'pdf' ? 'active' : ''}" data-import-tab="pdf">📄 PDFファイルをアップロード</button>
          <button class="chip ${state.importTab === 'text' ? 'active' : ''}" data-import-tab="text">📋 論文テキストを直接貼り付け</button>
        </div>

        ${
          state.importTab === 'pdf'
            ? `
              <div class="dropzone" id="pdfDropzone">
                <div class="dropzone-icon">📄</div>
                <div style="font-weight:700;font-size:15px;">
                  ${state.pdfFile ? esc(state.pdfFile.name) : 'ドイツ語・韓国語の論文PDFをドロップ、またはタップして選択'}
                </div>
                <div style="font-size:12.5px;color:var(--text-muted);margin-top:4px;">
                  PC・iPhone「ファイル」アプリ両対応 · Supports German &amp; Korean academic PDFs
                </div>
                <input type="file" id="pdfFileInput" accept="application/pdf,.pdf" class="hidden" />
              </div>

              ${
                state.pdfParsed
                  ? `
                    <div class="card-subtle" style="display:flex;flex-direction:column;gap:12px;">
                      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
                        <div class="chip-row">
                          <span class="badge badge-sage">✓ 解析完了</span>
                          <span class="badge">全 ${state.pdfParsed.numPages} ページ</span>
                          <span class="badge">推定言語: ${langLabel(state.pdfParsed.detectedLanguage)}</span>
                          <span class="badge">${state.pdfParsed.totalChars.toLocaleString()} 文字抽出</span>
                        </div>
                      </div>
                      <div class="form-grid">
                        <div class="field">
                          <label>抽出開始ページ / Start Page</label>
                          <input class="input" type="number" id="pdfStartInput" min="1" max="${state.pdfParsed.numPages}" value="${state.pdfStartPage}" />
                        </div>
                        <div class="field">
                          <label>抽出終了ページ / End Page（抄録・序論なら1〜4頁推奨）</label>
                          <input class="input" type="number" id="pdfEndInput" min="1" max="${state.pdfParsed.numPages}" value="${state.pdfEndPage}" />
                        </div>
                      </div>
                      ${
                        isGemini
                          ? `
                            <label style="display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer;">
                              <input type="checkbox" id="geminiNativePdfCheck" ${state.settings.geminiNativePdf ? 'checked' : ''} />
                              <span>Gemini API に PDF を直接送信する（テキスト埋め込みのないスキャンPDFでも高精度OCR読取可能）</span>
                            </label>
                          `
                          : ''
                      }
                      <details>
                        <summary style="cursor:pointer;font-size:12.5px;color:var(--text-secondary);">抽出テキストのプレビューを確認（選択ページ範囲）</summary>
                        <pre style="white-space:pre-wrap;font-size:12px;max-height:180px;overflow:auto;background:var(--bg-elevated);padding:10px;border-radius:8px;margin-top:8px;color:var(--text-secondary);">${esc(
                          slicePagesText(state.pdfParsed.pages, state.pdfStartPage, state.pdfEndPage, 3000)
                        )}</pre>
                      </details>
                    </div>
                  `
                  : ''
              }
            `
            : `
              <div class="field">
                <label>論文の抄録・本文テキストを貼り付け / Paste German or Korean Academic Passage</label>
                <textarea class="textarea" id="pasteTextInput" style="min-height:170px;" placeholder="ZGMTH / JSTOR / KCI / DBpia などからコピーしたドイツ語または韓国語の論文テキストを貼り付けてください…">${esc(state.pasteText)}</textarea>
              </div>
            `
        }

        <div class="form-grid">
          <div class="field">
            <label>対象言語 / Target Language</label>
            <select class="select" id="importLangSelect">
              <option value="auto" ${state.importLang === 'auto' ? 'selected' : ''}>自動判定 (Auto-detect DE / KO)</option>
              <option value="de" ${state.importLang === 'de' ? 'selected' : ''}>Deutsch (ドイツ語)</option>
              <option value="ko" ${state.importLang === 'ko' ? 'selected' : ''}>한국어 (韓国語)</option>
            </select>
          </div>
          <div class="field">
            <label>生成ボリューム / Module Size</label>
            <select class="select" id="importSizeSelect">
              <option value="standard" ${state.importVocabCount === 10 ? 'selected' : ''}>標準（抜粋5文 ＋ 語彙10語 ＋ 文法解説）</option>
              <option value="deep" ${state.importVocabCount === 14 ? 'selected' : ''}>詳細（抜粋7文 ＋ 語彙14語 ＋ 文法解説）</option>
              <option value="quick" ${state.importVocabCount === 6 ? 'selected' : ''}>クイック（抜粋3文 ＋ 語彙6語）</option>
            </select>
          </div>
        </div>

        <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
          <button class="btn btn-primary" id="runExtractBtn" ${state.isExtracting ? 'disabled' : ''}>
            ${state.isExtracting ? '⏳ APIで抽出・生成中…' : '✦ APIで学習モジュールを自動抽出・生成'}
          </button>
          ${state.extractStatus ? `<span style="font-size:13px;color:var(--text-secondary);">${esc(state.extractStatus)}</span>` : ''}
        </div>
      </div>

      ${state.extractedPreview ? renderExtractedPreview() : ''}
    </div>
  `;
}

function renderExtractedPreview() {
  const res = state.extractedPreview;
  const p = res.paper || {};
  const exc = res.excerpt || {};
  const vocList = res.vocab || [];
  const grmList = res.grammarNotes || [];

  return `
    <section class="card" style="display:flex;flex-direction:column;gap:16px;border-color:var(--sage);">
      <div class="section-header">
        <div>
          <div class="chip-row" style="margin-bottom:6px;">
            <span class="badge badge-sage">✓ 自動生成プレビュー / Ready to Save</span>
            ${langBadge(p.language || 'de')}
          </div>
          <h3 class="section-title">${esc(p.title || 'Untitled Paper')}</h3>
          <p class="section-sub">${esc(p.author || '')} (${esc(p.year || '')}) · ${esc(p.journal || '')}</p>
        </div>
        <div class="chip-row">
          <button class="btn btn-primary" id="saveExtractedModuleBtn">✓ このモジュールをライブラリへ保存</button>
          <button class="btn btn-sm" id="discardPreviewBtn">破棄</button>
        </div>
      </div>

      ${renderBilingual(p.summaryJa, p.summaryEn, { muted: true })}

      <div class="card-subtle">
        <div style="font-weight:700;font-size:13.5px;margin-bottom:8px;">¶ 生成された解説付き抜粋（${(exc.sentences || []).length} 文）</div>
        ${(exc.sentences || [])
          .slice(0, 3)
          .map(
            (s, i) => `
            <div style="padding:8px 0;border-top:${i ? '1px solid var(--border)' : 'none'};">
              <div style="font-family:var(--font-serif);font-size:14.5px;margin-bottom:4px;">${i + 1}. ${esc(s.text)}</div>
              ${renderBilingual(s.translationJa, s.translationEn, { muted: true, allowSplit: false })}
            </div>
          `
          )
          .join('')}
        ${(exc.sentences || []).length > 3 ? `<div style="font-size:12px;color:var(--text-muted);margin-top:4px;">…ほか ${(exc.sentences || []).length - 3} 文（保存後に論文読解タブで全文・全語注を閲覧可能）</div>` : ''}
      </div>

      <div class="card-subtle">
        <div style="font-weight:700;font-size:13.5px;margin-bottom:8px;">⊞ 抽出された語彙（保存する項目を選択: ${state.previewSelectedVocab.size}/${vocList.length}）</div>
        <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(min(260px,100%),1fr));gap:8px;">
          ${vocList
            .map(
              (v, idx) => `
              <label style="display:flex;align-items:flex-start;gap:8px;padding:8px 10px;background:var(--bg-elevated);border:1px solid var(--border);border-radius:8px;cursor:pointer;">
                <input type="checkbox" data-preview-voc="${idx}" ${state.previewSelectedVocab.has(idx) ? 'checked' : ''} style="margin-top:3px;" />
                <div style="min-width:0;">
                  <div style="font-weight:700;font-size:13.5px;">${esc(v.term)} ${v.hanja ? `<span style="color:var(--ko-color);">${esc(v.hanja)}</span>` : ''}</div>
                  <div style="font-size:12px;color:var(--text-secondary);">${esc(v.meaningJa)} / ${esc(v.meaningEn)}</div>
                </div>
              </label>
            `
            )
            .join('')}
        </div>
      </div>

      ${
        grmList.length
          ? `
            <div class="card-subtle">
              <div style="font-weight:700;font-size:13.5px;margin-bottom:6px;">§ 論文から抽出した文法・活用ポイント（${grmList.length} 件）</div>
              ${grmList
                .map(
                  (g) => `<div style="font-size:13px;padding:4px 0;">• <strong>${esc(g.titleJa || g.title)}</strong> — ${esc(g.titleEn || '')}</div>`
                )
                .join('')}
            </div>
          `
          : ''
      }
    </section>
  `;
}

/* ================= View 6: Settings & Data Management ================= */
function renderSettings() {
  const s = state.settings;
  const deVoices = getVoicesForLang('de');
  const koVoices = getVoicesForLang('ko');

  return `
    <div class="view-inner">
      <section class="card" style="display:flex;flex-direction:column;gap:14px;">
        <div>
          <h2 class="section-title">1. AI API 接続設定（PDF自動抽出・例文生成用）</h2>
          <p class="section-sub">APIキーはお使いのブラウザの localStorage のみに保存され、外部サーバーやソースコードには送信・保存されません。</p>
        </div>

        <div class="form-grid">
          <div class="field">
            <label>APIプロバイダー / Provider</label>
            <select class="select" id="setProvider">
              <option value="openai" ${s.provider === 'openai' ? 'selected' : ''}>OpenAI API (GPT-4o / GPT-4.1 / GPT-6 等)</option>
              <option value="gemini" ${s.provider === 'gemini' ? 'selected' : ''}>Google Gemini API (Gemini 2.5 Flash / Pro · PDF直接送信対応)</option>
              <option value="custom" ${s.provider === 'custom' ? 'selected' : ''}>Custom OpenAI互換エンドポイント</option>
            </select>
          </div>
          <div class="field">
            <label>モデル名 / Model</label>
            <input class="input" id="setModel" value="${esc(s.model)}" placeholder="${s.provider === 'gemini' ? 'gemini-2.5-flash' : 'gpt-4o'}" />
            <span class="field-hint">例: OpenAI → gpt-4o, gpt-4.1, gpt-6-luna ／ Gemini → gemini-2.5-flash, gemini-2.5-pro</span>
          </div>
        </div>

        <div class="field">
          <label>API Key</label>
          <input class="input" type="password" id="setApiKey" value="${esc(s.apiKey)}" placeholder="sk-... または AIza..." autocomplete="off" />
        </div>

        ${
          s.provider === 'custom'
            ? `
              <div class="field">
                <label>Custom Endpoint URL</label>
                <input class="input" id="setCustomEndpoint" value="${esc(s.customEndpoint)}" placeholder="https://.../v1/chat/completions" />
              </div>
            `
            : ''
        }

        <label style="display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer;">
          <input type="checkbox" id="setUseProxy" ${s.useLocalProxy ? 'checked' : ''} />
          <span>ローカルプロキシ（serve.py の /api/proxy）経由で接続する（CORS制限のあるカスタムAPI利用時のみON）</span>
        </label>

        <div class="chip-row">
          <button class="btn btn-primary" id="saveSettingsBtn">設定を保存 / Save Settings</button>
          <button class="btn" id="testApiBtn">接続テスト / Test Connection</button>
        </div>
      </section>

      <section class="card" style="display:flex;flex-direction:column;gap:14px;">
        <div>
          <div class="chip-row" style="margin-bottom:6px;">
            ${
              isOpenAITtsReady(s)
                ? `<span class="badge badge-sage">✓ OpenAI Neural 音声 有効 (${esc(s.openAITtsModel || 'gpt-4o-mini-tts')})</span>`
                : s.useOpenAITts
                  ? `<span class="badge badge-amber">⚠ OpenAI API キーを上の欄で設定すると有効になります</span>`
                  : `<span class="badge">現在は端末内蔵音声を使用中</span>`
            }
          </div>
          <h2 class="section-title">2. 音声読み上げ（TTS）設定 / Audio Pronunciation</h2>
          <p class="section-sub"><strong>OpenAI <code>gpt-4o-mini-tts</code>（推奨）</strong>を使うと、ドイツ語（標準 Hochdeutsch）・韓国語（ソウル標準語）を人間同等の自然な抑揚で音読します。一度再生した音声は端末に永久キャッシュされるため<strong>2回目以降はAPI課金ゼロ＆オフライン再生</strong>が可能です。</p>
        </div>

        <label style="display:flex;align-items:flex-start;gap:9px;font-size:13.5px;font-weight:600;cursor:pointer;padding:10px 12px;border-radius:var(--radius-sm);background:var(--bg-surface);border:1px solid var(--border-strong);">
          <input type="checkbox" id="setOpenAITts" ${s.useOpenAITts ? 'checked' : ''} style="margin-top:3px;" />
          <span>OpenAI Neural 音声を優先利用する（即時保存・単語/文法/論文全文再生すべてに対応）</span>
        </label>

        ${
          s.useOpenAITts
            ? `
              <div class="form-grid">
                <div class="field">
                  <label>OpenAI 音声モデル / TTS Model</label>
                  <select class="select" id="setOpenAITtsModel">
                    ${OPENAI_TTS_MODELS.map(
                      (m) =>
                        `<option value="${esc(m.id)}" ${(s.openAITtsModel || 'gpt-4o-mini-tts') === m.id ? 'selected' : ''}>${esc(m.label)}</option>`
                    ).join('')}
                  </select>
                  <span class="field-hint">コスパ最良は <code>gpt-4o-mini-tts</code>（約$0.015/分＋速度変更しても再課金なし）</span>
                </div>
                <div class="field">
                  <label>端末音声キャッシュ（2回目以降 $0）</label>
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:4px;">
                    <span id="audioCacheStatsLabel" style="font-size:12.5px;color:var(--text-secondary);">読み込み中…</span>
                    <button class="btn btn-sm" id="clearAudioCacheBtn">キャッシュを削除</button>
                  </div>
                </div>
              </div>

              <div class="form-grid">
                <div class="field">
                  <label>OpenAI ドイツ語ボイス (DE Voice)</label>
                  <select class="select" id="setOpenAIVoiceDe">
                    ${OPENAI_TTS_VOICES.map(
                      (v) =>
                        `<option value="${esc(v.id)}" ${(s.openAITtsVoiceDe || s.openAITtsVoice || 'sage') === v.id ? 'selected' : ''}>${esc(v.label)}</option>`
                    ).join('')}
                  </select>
                </div>
                <div class="field">
                  <label>OpenAI 韓国語ボイス (KO Voice)</label>
                  <select class="select" id="setOpenAIVoiceKo">
                    ${OPENAI_TTS_VOICES.map(
                      (v) =>
                        `<option value="${esc(v.id)}" ${(s.openAITtsVoiceKo || s.openAITtsVoice || 'coral') === v.id ? 'selected' : ''}>${esc(v.label)}</option>`
                    ).join('')}
                  </select>
                </div>
              </div>
            `
            : ''
        }

        <div class="form-grid">
          <div class="field">
            <label>読み上げ速度 / Speech Rate: <strong id="rateValLabel">${Number(s.ttsRate || 0.9).toFixed(2)}×</strong>（速度変更は追加課金ゼロ）</label>
            <input type="range" id="setTtsRate" min="0.55" max="1.25" step="0.05" value="${s.ttsRate || 0.9}" />
          </div>
          <div class="field">
            <label>API音声ボリューム増幅 / Volume Boost: <strong id="volBoostValLabel">${Math.round((Number(s.ttsVolumeBoost) || 2.2) * 100)}%</strong>（音割れ防止リミッター付き）</label>
            <input type="range" id="setTtsVolumeBoost" min="1.0" max="3.2" step="0.1" value="${Number(s.ttsVolumeBoost) || 2.2}" />
          </div>
        </div>

        <label style="display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer;">
          <input type="checkbox" id="setAutoSpeakCard" ${s.autoSpeakCard ? 'checked' : ''} />
          <span>フラッシュカード表示時に自動で発音を再生する（特にドイツ語の定着に効果的）</span>
        </label>

        <details style="font-size:12.5px;color:var(--text-secondary);">
          <summary style="cursor:pointer;font-weight:600;">オフライン／フォールバック用の端末内蔵音声設定</summary>
          <div class="form-grid" style="margin-top:10px;">
            <div class="field">
              <label>内蔵ドイツ語音声 (Fallback DE)</label>
              <select class="select" id="setVoiceDe">
                <option value="">自動選択（推奨: Anna / Helena 等）</option>
                ${deVoices.map((v) => `<option value="${esc(v.name)}" ${s.ttsVoiceDe === v.name ? 'selected' : ''}>${esc(v.name)} (${esc(v.lang)})</option>`).join('')}
              </select>
            </div>
            <div class="field">
              <label>内蔵韓国語音声 (Fallback KO)</label>
              <select class="select" id="setVoiceKo">
                <option value="">自動選択（推奨: Yuna / Sora 等）</option>
                ${koVoices.map((v) => `<option value="${esc(v.name)}" ${s.ttsVoiceKo === v.name ? 'selected' : ''}>${esc(v.name)} (${esc(v.lang)})</option>`).join('')}
              </select>
            </div>
          </div>
        </details>

        <div class="chip-row">
          <button class="speak-btn" data-speak="Die Klangfarbe bildet einen zentralen Gegenstand der neueren Musikwissenschaft." data-speak-lang="de" data-speak-test="1">🔊 Deutsch テスト再生</button>
          <button class="speak-btn" data-speak="본고는 20세기 한국에서의 서양음악 수용과 창작국악의 전개 과정을 고찰한다." data-speak-lang="ko" data-speak-test="1">🔊 한국어 テスト再生</button>
        </div>
      </section>

      <section class="card" style="display:flex;flex-direction:column;gap:14px;">
        <div>
          <h2 class="section-title">3. 表示レイアウト・データバックアップ / Display &amp; Backup</h2>
          <p class="section-sub">PCとスマホ間でのデータ移行にはJSONバックアップをご利用いただけます。</p>
        </div>

        <div class="form-grid">
          <div class="field">
            <label>文字サイズ / Font Size（iPad・スマホ対応・上部 Aa でも切替可）</label>
            <select class="select" id="setFontScale">
              <option value="0" ${Number(s.fontScale || 0) === 0 ? 'selected' : ''}>自動（PC: 100% / iPad・携帯: 115%）</option>
              <option value="0.9" ${Number(s.fontScale) === 0.9 ? 'selected' : ''}>小さめ (90%)</option>
              <option value="1" ${Number(s.fontScale) === 1 ? 'selected' : ''}>標準 (100%)</option>
              <option value="1.15" ${Number(s.fontScale) === 1.15 ? 'selected' : ''}>大きめ (115%)</option>
              <option value="1.3" ${Number(s.fontScale) === 1.3 ? 'selected' : ''}>特大 (130%・iPad/携帯推奨)</option>
              <option value="1.45" ${Number(s.fontScale) === 1.45 ? 'selected' : ''}>最大 (145%・ゆったり読書)</option>
            </select>
          </div>
          <div class="field">
            <label>画面の情報量 / Reading Density（上部「◎ 集中」でも切替可）</label>
            <select class="select" id="setReadingDensity">
              <option value="standard" ${(s.readingDensity || 'standard') === 'standard' ? 'selected' : ''}>標準（全情報を表示）</option>
              <option value="focus" ${s.readingDensity === 'focus' ? 'selected' : ''}>ゆったり・シンプル表示（タグや補足情報を隠して大きく表示）</option>
            </select>
          </div>
        </div>

        <div class="form-grid">
          <div class="field">
            <label>テーマ / Theme</label>
            <select class="select" id="setTheme">
              <option value="dark" ${s.theme === 'dark' ? 'selected' : ''}>Dark Scholar（ダークグレイ基調）</option>
              <option value="light" ${s.theme === 'light' ? 'selected' : ''}>Daylight Paper（明るい紙面調）</option>
            </select>
          </div>
          <div class="field">
            <label>日英同時解説レイアウト（PC画面）</label>
            <select class="select" id="setBiLayout">
              <option value="stack" ${s.bilingualLayout === 'stack' ? 'selected' : ''}>JA / EN 縦並び（読みやすい標準）</option>
              <option value="split" ${s.bilingualLayout === 'split' ? 'selected' : ''}>JA | EN 2カラム横並び（ワイド画面向け）</option>
            </select>
          </div>
        </div>

        <div class="chip-row">
          <button class="btn" id="exportJsonBtn">⬇ 全モジュールをJSON書き出し</button>
          <button class="btn" id="importJsonBtn">⬆ JSONバックアップを読み込み</button>
          <input type="file" id="importJsonFile" accept="application/json,.json" class="hidden" />
          <button class="btn btn-danger" id="resetSeedBtn">↺ 初期データへリセット</button>
        </div>
      </section>

      <section class="card" style="display:flex;flex-direction:column;gap:14px;">
        <div>
          <div class="chip-row" style="margin-bottom:6px;">
            <span class="badge badge-sage">Macアプリ ↔ スマホ 双方向同期</span>
            <span class="badge">${APP_VERSION}</span>
            <span class="badge">ローカル追加例文: ${state.vocab.reduce((acc, v) => acc + (v.extraExamples?.length || 0), 0)}件</span>
            ${state.lastSyncExtraCount !== null ? `<span class="badge">クラウド追加例文: ${state.lastSyncExtraCount}件</span>` : ''}
            ${state.lastSyncAt ? `<span class="badge">最終同期: ${esc(new Date(state.lastSyncAt).toLocaleString('ja-JP'))}</span>` : ''}
          </div>
          ${state.lastSyncError ? `<div style="font-size:12px;color:var(--coral);margin-bottom:6px;">⚠ 前回同期エラー: ${esc(state.lastSyncError)}</div>` : ''}
          <h2 class="section-title">4. クラウド同期設定（Google Drive 非公開同期 / GitHub Private対応）</h2>
          <p class="section-sub">SRS学習履歴・PDF抽出モジュール・お気に入り・削除状態をフィールド単位でマージし、PCアプリ（SCHOLIUM.app）とスマホ間で競合なく同期します。</p>
        </div>

        <div class="form-grid">
          <div class="field">
            <label>同期方式 / Sync Backend</label>
            <select class="select" id="setSyncProvider">
              <option value="none" ${s.syncProvider === 'none' ? 'selected' : ''}>オフ（端末ローカルのみ）</option>
              <option value="google_drive" ${s.syncProvider === 'google_drive' ? 'selected' : ''}>Google Drive 非公開同期（推奨・Google生態系完結・Web非公開）</option>
              <option value="github" ${s.syncProvider === 'github' ? 'selected' : ''}>GitHub リポジトリ同期（Privateリポジトリ対応・LEXICON互換）</option>
            </select>
          </div>
          <div class="field" style="justify-content:flex-end;">
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer;margin-top:22px;">
              <input type="checkbox" id="setAutoSync" ${s.autoSync ? 'checked' : ''} />
              <span>起動時・復帰時・変更後に自動で双方向同期する</span>
            </label>
          </div>
        </div>

        ${
          s.syncProvider === 'google_drive'
            ? `
              <div class="tip-callout" style="display:flex;flex-direction:column;gap:8px;">
                <div style="font-size:12.5px;font-weight:700;">Google Drive 非公開同期のセットアップ（約2分・完全無料）</div>
                <div style="font-size:12.5px;color:var(--text-secondary);line-height:1.6;">
                  1. <code>script.google.com</code> で新規プロジェクトを作成し、同梱の <code>cloud/google_drive_sync.gs</code> を貼り付け、<code>SECRET_TOKEN</code> を好きな合言葉に変更。<br/>
                  2. 「デプロイ → 新しいデプロイ → ウェブアプリ（実行: 自分 / アクセス: 全員）」で発行された URL を下に貼るだけ！データはあなたの Google Drive 内 <code>SCHOLIUM_Sync/scholium_sync_state.json</code> に非公開保存されます。
                </div>
                <div>
                  <button class="btn btn-sm" id="copyGasScriptBtn">📋 google_drive_sync.gs のコードをコピー</button>
                </div>
              </div>
              <div class="form-grid">
                <div class="field">
                  <label>Google Apps Script ウェブアプリ URL</label>
                  <input class="input" id="setGasUrl" value="${esc(s.gasSyncUrl)}" placeholder="https://script.google.com/macros/s/.../exec" />
                </div>
                <div class="field">
                  <label>合言葉 / Secret Passphrase</label>
                  <input class="input" type="password" id="setGasSecret" value="${esc(s.gasSyncSecret)}" placeholder="SECRET_TOKEN と同じ文字列" autocomplete="off" />
                </div>
              </div>
            `
            : ''
        }

        ${
          s.syncProvider === 'github'
            ? `
              <div class="form-grid">
                <div class="field">
                  <label>GitHub リポジトリ（Private推奨: user/repo）</label>
                  <input class="input" id="setGhRepo" value="${esc(s.githubRepo)}" placeholder="username/scholium-data" />
                </div>
                <div class="field">
                  <label>ブランチ / Branch</label>
                  <input class="input" id="setGhBranch" value="${esc(s.githubBranch || 'main')}" placeholder="main" />
                </div>
              </div>
              <div class="form-grid">
                <div class="field">
                  <label>GitHub Personal Access Token (Contents: Read &amp; Write)</label>
                  <input class="input" type="password" id="setGhToken" value="${esc(s.githubToken)}" placeholder="github_pat_... または ghp_..." autocomplete="off" />
                </div>
                <div class="field">
                  <label>同期ファイルパス</label>
                  <input class="input" id="setGhPath" value="${esc(s.githubSyncPath || 'data/scholium_sync_state.json')}" />
                </div>
              </div>
            `
            : ''
        }

        <div class="chip-row">
          <button class="btn btn-primary" id="saveSyncSettingsBtn">同期設定を保存</button>
          <button class="btn" id="runSyncNowBtn">↻ 今すぐ双方向同期を実行</button>
          <button class="btn" id="forceAppUpdateBtn" title="古いPWAキャッシュを破棄して最新バージョンを読み込む">🔄 アプリを最新版へ強制更新</button>
        </div>
      </section>
    </div>
  `;
}

/* ================= Render & Event Binding ================= */
function render() {
  const container = document.getElementById('viewContainer');
  if (!container) return;

  if (state.view === 'home') container.innerHTML = renderHome();
  else if (state.view === 'vocab') container.innerHTML = renderVocab();
  else if (state.view === 'grammar') container.innerHTML = renderGrammar();
  else if (state.view === 'reader') container.innerHTML = renderReader();
  else if (state.view === 'import') container.innerHTML = renderImport();
  else if (state.view === 'settings') container.innerHTML = renderSettings();

  bindViewEvents();
}

function bindViewEvents() {
  // Persistent Shuffle & Reset Order handlers (shared across Home, Vocab, Grammar, Reader)
  document.querySelectorAll('[data-shuffle-section]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sec = btn.dataset.shuffleSection;
      if (sec === 'vocab') {
        const items = state.vocab.filter((v) => v.language === state.lang);
        shuffleSection('vocab', items);
        if (state.vocabMode === 'srs') buildSrsQueue();
        showToast('🔀 語彙の順番をシャッフルして保存しました（次回も保持）');
      } else if (sec === 'excerpts') {
        const items = state.excerpts.filter((e) => e.language === state.lang);
        const ids = shuffleSection('excerpts', items);
        if (ids.length) {
          state.selectedExcerptId = ids[0];
          state.selectedSentenceIdx = 0;
        }
        showToast('🔀 論文抜粋の順番をシャッフルして保存しました（次回も保持）');
      } else if (sec === 'papers') {
        const items = state.papers.filter((p) => p.language === state.lang);
        shuffleSection('papers', items);
        showToast('🔀 収録論文の順番をシャッフルして保存しました（次回も保持）');
      } else if (sec === 'grammar') {
        const items = state.grammar.filter((g) => g.language === state.lang);
        const ids = shuffleSection('grammar', items);
        if (ids.length) state.selectedGrammarId = ids[0];
        showToast('🔀 文法モジュールの順番をシャッフルして保存しました（次回も保持）');
      }
      render();
    });
  });

  document.querySelectorAll('[data-reset-order]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sec = btn.dataset.resetOrder;
      resetSectionOrder(sec);
      if (sec === 'vocab' && state.vocabMode === 'srs') buildSrsQueue();
      showToast('↺ 元の順番に戻しました');
      render();
    });
  });

  // Home view events
  document.getElementById('homeQuickSrsBtn')?.addEventListener('click', () => {
    state.vocabMode = 'srs';
    state.vocabCategory = 'due';
    buildSrsQueue();
    if (!state.srsQueue.length) {
      state.vocabCategory = 'all';
      buildSrsQueue();
    }
    setView('vocab');
  });
  document.getElementById('homeRefresherBtn')?.addEventListener('click', openRefresherCheatSheet);
  document.getElementById('homeOpenImportBtn')?.addEventListener('click', () => setView('import'));
  document.getElementById('homeSwitchLangBtn')?.addEventListener('click', () => setLang(state.lang === 'de' ? 'ko' : 'de'));

  document.querySelectorAll('[data-jump-view]').forEach((el) => {
    el.addEventListener('click', () => {
      if (el.dataset.jumpCat) {
        state.vocabCategory = el.dataset.jumpCat;
        state.vocabMode = 'browse';
      }
      setView(el.dataset.jumpView);
    });
  });

  document.querySelectorAll('[data-open-excerpt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedExcerptId = btn.dataset.openExcerpt;
      state.selectedSentenceIdx = 0;
      setView('reader');
    });
  });

  document.querySelectorAll('[data-open-paper-vocab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.vocabPaperFilter = btn.dataset.openPaperVocab;
      state.vocabCategory = 'all';
      state.vocabMode = 'browse';
      setView('vocab');
    });
  });

  // Vocab view events
  document.querySelectorAll('[data-vmode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.vocabMode = btn.dataset.vmode;
      if (state.vocabMode === 'srs') buildSrsQueue();
      render();
    });
  });
  document.querySelectorAll('[data-vcat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.vocabCategory = btn.dataset.vcat;
      if (state.vocabMode === 'srs') buildSrsQueue();
      render();
    });
  });
  document.getElementById('vocabPaperSelect')?.addEventListener('change', (e) => {
    state.vocabPaperFilter = e.target.value;
    if (state.vocabMode === 'srs') buildSrsQueue();
    render();
  });
  const searchEl = document.getElementById('vocabSearchInput');
  if (searchEl) {
    searchEl.addEventListener('input', (e) => {
      state.vocabQuery = e.target.value;
      const pos = e.target.selectionStart;
      if (state.vocabMode === 'srs') buildSrsQueue();
      render();
      const nextEl = document.getElementById('vocabSearchInput');
      if (nextEl) {
        nextEl.focus();
        nextEl.setSelectionRange(pos, pos);
      }
    });
  }
  document.getElementById('addVocabBtn')?.addEventListener('click', openAddVocabModal);

  document.getElementById('flashcardBox')?.addEventListener('click', (e) => {
    if (e.target.closest('[data-stop-flip]')) return;
    state.srsFlipped = !state.srsFlipped;
    render();
  });
  document.getElementById('flipCardBtn')?.addEventListener('click', () => {
    state.srsFlipped = true;
    render();
  });
  document.getElementById('restartSrsBtn')?.addEventListener('click', () => {
    state.vocabCategory = 'all';
    buildSrsQueue();
    render();
  });

  document.querySelectorAll('[data-srs-grade]').forEach((btn) => {
    btn.addEventListener('click', () => handleSrsGrade(Number(btn.dataset.srsGrade)));
  });

  document.querySelectorAll('[data-toggle-fav]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const idx = state.vocab.findIndex((v) => v.id === btn.dataset.toggleFav);
      if (idx < 0) return;
      const saved = await saveVocabItem({ ...state.vocab[idx], favorite: !state.vocab[idx].favorite });
      state.vocab[idx] = saved;
      const qIdx = state.srsQueue.findIndex((v) => v.id === saved.id);
      if (qIdx >= 0) state.srsQueue[qIdx] = saved;
      scheduleAutoSync();
      render();
    });
  });

  document.querySelectorAll('[data-del-vocab]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.delVocab;
      await deleteVocabItem(id);
      recordTombstone(id);
      state.vocab = state.vocab.filter((v) => v.id !== id);
      showToast('語彙を削除しました');
      scheduleAutoSync();
      render();
    });
  });

  document.querySelectorAll('[data-ai-example]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const idx = state.vocab.findIndex((v) => v.id === btn.dataset.aiExample);
      if (idx < 0) return;
      const card = state.vocab[idx];
      btn.disabled = true;
      btn.textContent = '生成中…';
      try {
        const res = await generateExtraExample({ settings: state.settings, card });
        const newEx = {
          id: `ex_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          example: (res.example || '').trim(),
          exampleJa: (res.exampleJa || '').trim(),
          exampleEn: (res.exampleEn || '').trim(),
          createdAt: Date.now()
        };
        if (!newEx.example) throw new Error('生成された例文が空でした');
        const nextExtras = [...(card.extraExamples || []), newEx];
        const saved = await saveVocabItem({ ...card, extraExamples: nextExtras });
        state.vocab[idx] = saved;
        const qIdx = state.srsQueue.findIndex((v) => v.id === saved.id);
        if (qIdx >= 0) state.srsQueue[qIdx] = saved;
        showToast(`新しい学術例文を追加しました（計${(saved.example ? 1 : 0) + saved.extraExamples.length}件・即同期）`);
        scheduleAutoSync(true, { showError: true });
        render();
      } catch (err) {
        showToast(err.message, 4000);
        btn.disabled = false;
        btn.textContent = '✦ 別例文を追加';
      }
    });
  });

  document.querySelectorAll('[data-del-extra-ex]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const [vocabId, exId] = String(btn.dataset.delExtraEx || '').split('::');
      const idx = state.vocab.findIndex((v) => v.id === vocabId);
      if (idx < 0 || !exId) return;
      const card = state.vocab[idx];
      const nextExtras = (card.extraExamples || []).filter((ex) => ex.id !== exId);
      const saved = await saveVocabItem({ ...card, extraExamples: nextExtras });
      state.vocab[idx] = saved;
      const qIdx = state.srsQueue.findIndex((v) => v.id === saved.id);
      if (qIdx >= 0) state.srsQueue[qIdx] = saved;
      recordTombstone(exId);
      showToast('追加例文を削除しました');
      scheduleAutoSync(true, { showError: true });
      render();
    });
  });

  // Grammar view events
  document.querySelectorAll('[data-grm-level]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.grammarLevel = btn.dataset.grmLevel;
      state.selectedGrammarId = null;
      render();
    });
  });
  const grammarSearch = document.getElementById('grammarSearchInput');
  if (grammarSearch) {
    grammarSearch.addEventListener('input', (e) => {
      state.grammarQuery = e.target.value;
      const pos = e.target.selectionStart;
      render();
      const next = document.getElementById('grammarSearchInput');
      if (next) {
        next.focus();
        next.setSelectionRange(pos, pos);
      }
    });
  }
  document.getElementById('prevGrammarBtn')?.addEventListener('click', () => {
    const list = getFilteredGrammar();
    const idx = list.findIndex((m) => m.id === state.selectedGrammarId);
    if (idx > 0) {
      state.selectedGrammarId = list[idx - 1].id;
      state.grammarTocExpanded = false;
      render();
    }
  });
  document.getElementById('nextGrammarBtn')?.addEventListener('click', () => {
    const list = getFilteredGrammar();
    const idx = list.findIndex((m) => m.id === state.selectedGrammarId);
    if (idx >= 0 && idx < list.length - 1) {
      state.selectedGrammarId = list[idx + 1].id;
      state.grammarTocExpanded = false;
      render();
    }
  });
  document.getElementById('toggleGrammarTocBtn')?.addEventListener('click', () => {
    state.grammarTocExpanded = !state.grammarTocExpanded;
    render();
  });
  document.querySelectorAll('[data-grm-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedGrammarId = btn.dataset.grmId;
      state.grammarTocExpanded = false;
      state.grammarQuery = '';
      render();
    });
  });
  document.getElementById('toggleGrammarDoneBtn')?.addEventListener('click', async () => {
    const mod = state.grammar.find((g) => g.id === state.selectedGrammarId);
    if (!mod) return;
    mod.completed = !mod.completed;
    await saveGrammarItem(mod);
    if (mod.completed) {
      state.stats = recordActivity('drill');
      updateNavChrome();
    }
    scheduleAutoSync();
    render();
  });
  document.querySelectorAll('[data-drill-key]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.drillKey;
      const optIdx = Number(btn.dataset.drillOpt);
      state.drillAnswers[key] = optIdx;
      state.stats = recordActivity('drill');
      updateNavChrome();
      render();
    });
  });

  // Reader view events
  document.querySelectorAll('[data-reader-topic]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.readerTopic = btn.dataset.readerTopic;
      state.selectedExcerptId = null;
      state.selectedSentenceIdx = 0;
      render();
    });
  });
  document.getElementById('toggleReaderListBtn')?.addEventListener('click', () => {
    state.readerListExpanded = !state.readerListExpanded;
    render();
  });
  document.getElementById('prevExcerptBtn')?.addEventListener('click', () => {
    const list = getFilteredExcerpts();
    const idx = list.findIndex((e) => e.id === state.selectedExcerptId);
    if (idx > 0) {
      stopSpeaking();
      state.isPlayingPassage = false;
      state.playingSentenceIdx = -1;
      state.selectedExcerptId = list[idx - 1].id;
      state.selectedSentenceIdx = 0;
      state.readerListExpanded = false;
      render();
    }
  });
  document.getElementById('nextExcerptBtn')?.addEventListener('click', () => {
    const list = getFilteredExcerpts();
    const idx = list.findIndex((e) => e.id === state.selectedExcerptId);
    if (idx >= 0 && idx < list.length - 1) {
      stopSpeaking();
      state.isPlayingPassage = false;
      state.playingSentenceIdx = -1;
      state.selectedExcerptId = list[idx + 1].id;
      state.selectedSentenceIdx = 0;
      state.readerListExpanded = false;
      render();
    }
  });
  const readerSearch = document.getElementById('readerSearchInput');
  if (readerSearch) {
    readerSearch.addEventListener('input', (e) => {
      state.readerQuery = e.target.value;
      const pos = e.target.selectionStart;
      render();
      const next = document.getElementById('readerSearchInput');
      if (next) {
        next.focus();
        next.setSelectionRange(pos, pos);
      }
    });
  }
  document.querySelectorAll('[data-exc-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      stopSpeaking();
      state.isPlayingPassage = false;
      state.playingSentenceIdx = -1;
      state.selectedExcerptId = btn.dataset.excId;
      state.selectedSentenceIdx = 0;
      state.readerListExpanded = false;
      state.readerQuery = '';
      render();
    });
  });
  document.querySelectorAll('[data-sent-idx]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-stop-select]')) return;
      state.selectedSentenceIdx = Number(el.dataset.sentIdx);
      render();
    });
  });
  document.getElementById('prevSentBtn')?.addEventListener('click', () => {
    if (state.selectedSentenceIdx > 0) {
      state.selectedSentenceIdx -= 1;
      render();
    }
  });
  document.getElementById('nextSentBtn')?.addEventListener('click', () => {
    const active = state.excerpts.find((e) => e.id === state.selectedExcerptId);
    if (active && state.selectedSentenceIdx < (active.sentences?.length || 1) - 1) {
      state.selectedSentenceIdx += 1;
      render();
    }
  });
  document.getElementById('toggleCleanModeBtn')?.addEventListener('click', () => {
    state.readerCleanMode = !state.readerCleanMode;
    render();
  });
  document.getElementById('playPassageBtn')?.addEventListener('click', () => {
    const active = state.excerpts.find((e) => e.id === state.selectedExcerptId);
    if (!active) return;
    if (state.isPlayingPassage) {
      stopSpeaking();
      state.isPlayingPassage = false;
      state.playingSentenceIdx = -1;
      render();
      return;
    }
    state.isPlayingPassage = true;
    speakSentenceSequence(active.sentences || [], active.language, state.settings, {
      onSentenceStart: (idx) => {
        state.playingSentenceIdx = idx;
        state.selectedSentenceIdx = idx;
        render();
      },
      onFallback: (err) => {
        showToast(`⚠ OpenAI音声エラー: ${err.message}（内蔵音声へ切替）`, 4500);
      },
      onFinish: () => {
        state.isPlayingPassage = false;
        state.playingSentenceIdx = -1;
        render();
      }
    });
  });
  document.getElementById('deleteExcerptBtn')?.addEventListener('click', async () => {
    const id = state.selectedExcerptId;
    if (!id) return;
    await deleteExcerptItem(id);
    recordTombstone(id);
    state.excerpts = state.excerpts.filter((e) => e.id !== id);
    state.selectedExcerptId = null;
    showToast('抜粋モジュールを削除しました');
    scheduleAutoSync();
    render();
  });
  document.querySelectorAll('[data-save-gloss]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const active = state.excerpts.find((e) => e.id === state.selectedExcerptId);
      const sent = active?.sentences?.[state.selectedSentenceIdx];
      const g = sent?.glosses?.[Number(btn.dataset.saveGloss)];
      if (!g) return;
      const saved = await saveVocabItem({
        language: active.language,
        category: 'musicology',
        term: g.lemma || g.surface,
        reading: g.meta || '',
        pos: 'From Reader',
        tags: ['論文から保存'],
        meaningJa: g.meaningJa,
        meaningEn: g.meaningEn,
        example: sent.text,
        exampleJa: sent.translationJa,
        exampleEn: sent.translationEn,
        paperId: active.paperId || '',
        sourceType: 'manual'
      });
      state.vocab.unshift(saved);
      showToast(`「${saved.term}」を語彙帳に保存しました`);
      scheduleAutoSync();
    });
  });

  // Import view events
  document.getElementById('importGoSettingsBtn')?.addEventListener('click', () => setView('settings'));
  document.querySelectorAll('[data-import-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.importTab = btn.dataset.importTab;
      render();
    });
  });

  const dropzone = document.getElementById('pdfDropzone');
  const fileInput = document.getElementById('pdfFileInput');
  if (dropzone && fileInput) {
    dropzone.addEventListener('click', () => fileInput.click());
    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
      const file = e.dataTransfer?.files?.[0];
      if (file) handlePdfFileSelected(file);
    });
    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      if (file) handlePdfFileSelected(file);
    });
  }

  document.getElementById('pdfStartInput')?.addEventListener('change', (e) => {
    state.pdfStartPage = Math.max(1, Number(e.target.value) || 1);
    render();
  });
  document.getElementById('pdfEndInput')?.addEventListener('change', (e) => {
    state.pdfEndPage = Math.max(state.pdfStartPage, Number(e.target.value) || state.pdfStartPage);
    render();
  });
  document.getElementById('geminiNativePdfCheck')?.addEventListener('change', (e) => {
    state.settings = saveSettings({ ...state.settings, geminiNativePdf: e.target.checked });
  });
  document.getElementById('pasteTextInput')?.addEventListener('input', (e) => {
    state.pasteText = e.target.value;
  });
  document.getElementById('importLangSelect')?.addEventListener('change', (e) => {
    state.importLang = e.target.value;
  });
  document.getElementById('importSizeSelect')?.addEventListener('change', (e) => {
    const val = e.target.value;
    if (val === 'deep') {
      state.importSentenceCount = 7;
      state.importVocabCount = 14;
    } else if (val === 'quick') {
      state.importSentenceCount = 3;
      state.importVocabCount = 6;
    } else {
      state.importSentenceCount = 5;
      state.importVocabCount = 10;
    }
  });
  document.getElementById('runExtractBtn')?.addEventListener('click', handleRunExtraction);
  document.getElementById('saveExtractedModuleBtn')?.addEventListener('click', handleSaveExtractedModule);
  document.getElementById('discardPreviewBtn')?.addEventListener('click', () => {
    state.extractedPreview = null;
    render();
  });
  document.querySelectorAll('[data-preview-voc]').forEach((chk) => {
    chk.addEventListener('change', () => {
      const idx = Number(chk.dataset.previewVoc);
      if (chk.checked) state.previewSelectedVocab.add(idx);
      else state.previewSelectedVocab.delete(idx);
      render();
    });
  });

  // Settings view events
  document.getElementById('setProvider')?.addEventListener('change', (e) => {
    const provider = e.target.value;
    const defaultModel = provider === 'gemini' ? 'gemini-2.5-flash' : 'gpt-4o';
    state.settings = saveSettings({ ...state.settings, provider, model: defaultModel });
    render();
  });
  document.getElementById('setTtsRate')?.addEventListener('input', (e) => {
    const val = Number(e.target.value);
    const lbl = document.getElementById('rateValLabel');
    if (lbl) lbl.textContent = `${val.toFixed(2)}×`;
    state.settings = saveSettings({ ...state.settings, ttsRate: val });
    applyThemeAndPrefs();
  });
  document.getElementById('setTtsVolumeBoost')?.addEventListener('input', (e) => {
    const val = Number(e.target.value);
    const lbl = document.getElementById('volBoostValLabel');
    if (lbl) lbl.textContent = `${Math.round(val * 100)}%`;
    state.settings = saveSettings({ ...state.settings, ttsVolumeBoost: val });
  });
  document.getElementById('setAutoSpeakCard')?.addEventListener('change', (e) => {
    state.settings = saveSettings({ ...state.settings, autoSpeakCard: Boolean(e.target.checked) });
    showToast(e.target.checked ? 'フラッシュカード自動発音を ON にしました' : '自動発音を OFF にしました');
  });
  document.getElementById('setFontScale')?.addEventListener('change', (e) => {
    state.settings = saveSettings({ ...state.settings, fontScale: Number(e.target.value) });
    applyThemeAndPrefs();
    showToast('文字サイズを変更しました');
  });
  document.getElementById('setReadingDensity')?.addEventListener('change', (e) => {
    state.settings = saveSettings({ ...state.settings, readingDensity: e.target.value });
    applyThemeAndPrefs();
    showToast(e.target.value === 'focus' ? 'ゆったり・シンプル表示に切り替えました' : '標準表示に切り替えました');
  });
  document.getElementById('setOpenAITts')?.addEventListener('change', (e) => {
    const checked = Boolean(e.target.checked);
    const keyInput = document.getElementById('setApiKey')?.value.trim();
    const next = {
      ...state.settings,
      useOpenAITts: checked,
      ...(keyInput ? { apiKey: keyInput } : {})
    };
    state.settings = saveSettings(next);
    if (checked && !isOpenAITtsReady(state.settings)) {
      showToast('OpenAI 音声を ON に保存しました（上の欄に OpenAI API キーを入力してください）', 4000);
    } else {
      showToast(checked ? `✓ OpenAI Neural 音声 (${state.settings.openAITtsModel || 'gpt-4o-mini-tts'}) を有効化しました` : '端末内蔵音声へ切り替えました');
    }
    render();
  });
  document.getElementById('setOpenAITtsModel')?.addEventListener('change', (e) => {
    state.settings = saveSettings({ ...state.settings, openAITtsModel: e.target.value });
    showToast(`音声モデルを ${e.target.value} に保存しました`);
    render();
  });
  document.getElementById('setOpenAIVoiceDe')?.addEventListener('change', (e) => {
    state.settings = saveSettings({ ...state.settings, openAITtsVoiceDe: e.target.value });
    showToast(`ドイツ語ボイスを ${e.target.value} に保存しました`);
  });
  document.getElementById('setOpenAIVoiceKo')?.addEventListener('change', (e) => {
    state.settings = saveSettings({ ...state.settings, openAITtsVoiceKo: e.target.value });
    showToast(`韓国語ボイスを ${e.target.value} に保存しました`);
  });
  document.getElementById('setVoiceDe')?.addEventListener('change', (e) => {
    state.settings = saveSettings({ ...state.settings, ttsVoiceDe: e.target.value });
  });
  document.getElementById('setVoiceKo')?.addEventListener('change', (e) => {
    state.settings = saveSettings({ ...state.settings, ttsVoiceKo: e.target.value });
  });
  const cacheLbl = document.getElementById('audioCacheStatsLabel');
  if (cacheLbl) {
    getAudioCacheStats().then(({ count, bytes }) => {
      const mb = (bytes / (1024 * 1024)).toFixed(2);
      cacheLbl.textContent = `${count} 件キャッシュ済み（約 ${mb} MB）`;
    });
  }
  document.getElementById('clearAudioCacheBtn')?.addEventListener('click', async () => {
    await clearAudioCache();
    showToast('音声キャッシュを削除しました');
    render();
  });
  document.getElementById('setTheme')?.addEventListener('change', (e) => {
    state.settings = saveSettings({ ...state.settings, theme: e.target.value });
    applyThemeAndPrefs();
  });
  document.getElementById('setBiLayout')?.addEventListener('change', (e) => {
    state.settings = saveSettings({ ...state.settings, bilingualLayout: e.target.value });
    applyThemeAndPrefs();
  });
  document.getElementById('saveSettingsBtn')?.addEventListener('click', () => {
    const next = {
      ...state.settings,
      provider: document.getElementById('setProvider')?.value || state.settings.provider,
      model: document.getElementById('setModel')?.value.trim() || state.settings.model,
      apiKey: document.getElementById('setApiKey')?.value.trim() || '',
      customEndpoint: document.getElementById('setCustomEndpoint')?.value.trim() || state.settings.customEndpoint,
      useLocalProxy: Boolean(document.getElementById('setUseProxy')?.checked),
      ttsVoiceDe: document.getElementById('setVoiceDe')?.value ?? state.settings.ttsVoiceDe,
      ttsVoiceKo: document.getElementById('setVoiceKo')?.value ?? state.settings.ttsVoiceKo,
      useOpenAITts: Boolean(document.getElementById('setOpenAITts')?.checked),
      openAITtsModel: document.getElementById('setOpenAITtsModel')?.value || state.settings.openAITtsModel || 'gpt-4o-mini-tts',
      openAITtsVoiceDe: document.getElementById('setOpenAIVoiceDe')?.value || state.settings.openAITtsVoiceDe || 'sage',
      openAITtsVoiceKo: document.getElementById('setOpenAIVoiceKo')?.value || state.settings.openAITtsVoiceKo || 'coral'
    };
    state.settings = saveSettings(next);
    applyThemeAndPrefs();
    showToast('設定を保存しました');
    render();
  });
  document.getElementById('testApiBtn')?.addEventListener('click', async () => {
    // Save current inputs first
    const next = {
      ...state.settings,
      provider: document.getElementById('setProvider')?.value || state.settings.provider,
      model: document.getElementById('setModel')?.value.trim() || state.settings.model,
      apiKey: document.getElementById('setApiKey')?.value.trim() || '',
      customEndpoint: document.getElementById('setCustomEndpoint')?.value.trim() || state.settings.customEndpoint,
      useLocalProxy: Boolean(document.getElementById('setUseProxy')?.checked)
    };
    state.settings = saveSettings(next);
    showToast('API接続をテストしています…');
    try {
      const ok = await testApiConnection(state.settings);
      showToast(ok ? '✓ API接続に成功しました！' : '接続応答を確認できませんでした');
    } catch (err) {
      showToast(err.message, 4500);
    }
  });
  document.getElementById('exportJsonBtn')?.addEventListener('click', async () => {
    const data = await exportFullBackup();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `scholium-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('バックアップJSONをダウンロードしました');
  });
  document.getElementById('importJsonBtn')?.addEventListener('click', () => {
    document.getElementById('importJsonFile')?.click();
  });
  document.getElementById('importJsonFile')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const data = await importFullBackup(JSON.parse(text));
      state.vocab = data.vocab;
      state.excerpts = data.excerpts;
      state.grammar = data.grammar;
      state.papers = data.papers;
      showToast('バックアップを読み込みました！');
      render();
    } catch (err) {
      showToast(`読み込みエラー: ${err.message}`, 4000);
    }
  });
  document.getElementById('resetSeedBtn')?.addEventListener('click', async () => {
    if (!confirm('初期データへリセットしますか？（PDF追加データや学習履歴も初期化されます）')) return;
    const data = await resetAllData();
    state.vocab = data.vocab;
    state.excerpts = data.excerpts;
    state.grammar = data.grammar;
    state.papers = data.papers;
    showToast('初期データへリセットしました');
    render();
  });

  // Sync Settings listeners
  document.getElementById('setSyncProvider')?.addEventListener('change', (e) => {
    state.settings = saveSettings({ ...state.settings, syncProvider: e.target.value });
    updateSyncButton();
    render();
  });
  document.getElementById('copyGasScriptBtn')?.addEventListener('click', async () => {
    try {
      const res = await fetch('./cloud/google_drive_sync.gs');
      const code = await res.text();
      await navigator.clipboard.writeText(code);
      showToast('✓ google_drive_sync.gs をクリップボードにコピーしました！');
    } catch {
      showToast('フォルダ内の cloud/google_drive_sync.gs を開いてコピーしてください', 4000);
    }
  });
  const persistSyncInputs = () => {
    const next = {
      ...state.settings,
      syncProvider: document.getElementById('setSyncProvider')?.value || state.settings.syncProvider,
      autoSync: Boolean(document.getElementById('setAutoSync')?.checked),
      gasSyncUrl: document.getElementById('setGasUrl')?.value.trim() ?? state.settings.gasSyncUrl,
      gasSyncSecret: document.getElementById('setGasSecret')?.value.trim() ?? state.settings.gasSyncSecret,
      githubRepo: document.getElementById('setGhRepo')?.value.trim() ?? state.settings.githubRepo,
      githubBranch: document.getElementById('setGhBranch')?.value.trim() || state.settings.githubBranch || 'main',
      githubToken: document.getElementById('setGhToken')?.value.trim() ?? state.settings.githubToken,
      githubSyncPath: document.getElementById('setGhPath')?.value.trim() || state.settings.githubSyncPath || 'data/scholium_sync_state.json'
    };
    state.settings = saveSettings(next);
    updateSyncButton();
  };
  document.getElementById('saveSyncSettingsBtn')?.addEventListener('click', () => {
    persistSyncInputs();
    showToast('同期設定を保存しました');
  });
  document.getElementById('runSyncNowBtn')?.addEventListener('click', () => {
    persistSyncInputs();
    triggerCloudSync(true);
  });
  document.getElementById('forceAppUpdateBtn')?.addEventListener('click', async () => {
    showToast('キャッシュを更新して最新バージョンを読み込みます…');
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister()));
      }
    } catch {
      // ignore
    }
    location.reload();
  });
}

/* ================= Action Handlers ================= */
async function handleSrsGrade(grade) {
  const card = state.srsQueue[state.srsIndex];
  if (!card) return;
  const updated = applySrsGrade(card, grade);
  await saveVocabItem(updated);
  const idxInState = state.vocab.findIndex((v) => v.id === updated.id);
  if (idxInState >= 0) state.vocab[idxInState] = updated;
  state.stats = recordActivity('review');
  updateNavChrome();
  state.srsIndex += 1;
  state.srsFlipped = false;
  scheduleAutoSync();
  render();
  if (state.settings.autoSpeakCard && state.srsQueue[state.srsIndex]) {
    const nextCard = state.srsQueue[state.srsIndex];
    speakText(nextCard.term, nextCard.language, state.settings);
  }
}

async function handlePdfFileSelected(file) {
  if (!file.name.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') {
    showToast('PDFファイルを選択してください');
    return;
  }
  state.pdfFile = file;
  state.pdfParsed = null;
  state.extractStatus = 'PDFを解析しています…';
  render();

  try {
    const parsed = await extractPdfPages(file, (p, total) => {
      state.extractStatus = `PDFページ読み込み中 (${p}/${total})…`;
    });
    state.pdfParsed = parsed;
    state.pdfStartPage = 1;
    state.pdfEndPage = Math.min(4, parsed.numPages);
    state.extractStatus = '';
    if (parsed.totalChars < 60 && state.settings.provider !== 'gemini') {
      showToast('抽出文字数が少ないです（スキャンPDFの可能性があります。Gemini直接PDF送信がおすすめです）', 5000);
    } else {
      showToast(`PDF読み込み完了（${parsed.numPages}ページ・推定: ${langLabel(parsed.detectedLanguage)}）`);
    }
  } catch (err) {
    state.extractStatus = `PDF.js解析エラー: ${err.message}（Gemini直接送信またはテキスト貼付も利用できます）`;
    showToast(err.message, 4500);
  }
  render();
}

async function handleRunExtraction() {
  if (!state.settings.apiKey?.trim()) {
    showToast('まず「設定」タブで API キーを入力してください', 3500);
    setView('settings');
    return;
  }

  let targetLang = state.importLang;
  let sourceText = '';
  let pdfBase64 = null;
  let fileName = '';

  if (state.importTab === 'pdf') {
    if (!state.pdfFile) {
      showToast('PDFファイルを選択してください');
      return;
    }
    fileName = state.pdfFile.name;
    const useGeminiNative = state.settings.provider === 'gemini' && state.settings.geminiNativePdf;
    if (useGeminiNative) {
      if (state.pdfFile.size > 18 * 1024 * 1024) {
        showToast('PDFサイズが大きすぎます（18MB以下推奨）。テキスト抽出モードをお試しください。', 4500);
        return;
      }
      pdfBase64 = await fileToBase64(state.pdfFile);
      if (targetLang === 'auto') {
        targetLang = state.pdfParsed?.detectedLanguage || state.lang;
      }
    } else {
      if (!state.pdfParsed) {
        showToast('PDFテキストを抽出できませんでした。テキスト貼付またはGemini直接送信をお試しください。', 4500);
        return;
      }
      sourceText = slicePagesText(state.pdfParsed.pages, state.pdfStartPage, state.pdfEndPage, 18000);
      if (sourceText.length < 40) {
        showToast('選択ページ範囲に十分なテキストが見つかりません。ページ範囲を変更してください。', 4000);
        return;
      }
      if (targetLang === 'auto') targetLang = state.pdfParsed.detectedLanguage;
    }
  } else {
    sourceText = state.pasteText.trim();
    if (sourceText.length < 30) {
      showToast('解析するドイツ語または韓国語の論文テキストを貼り付けてください');
      return;
    }
    fileName = 'Pasted Academic Text';
    if (targetLang === 'auto') targetLang = detectLanguageFromText(sourceText);
  }

  state.isExtracting = true;
  state.extractStatus = `${langLabel(targetLang)} モジュールをAPIで自動抽出・生成中（15〜40秒ほどかかります）…`;
  state.extractedPreview = null;
  render();

  try {
    const result = await extractModuleFromPaper({
      settings: state.settings,
      language: targetLang,
      sourceText,
      pdfBase64,
      fileName,
      options: {
        sentenceCount: state.importSentenceCount,
        vocabCount: state.importVocabCount
      }
    });
    if (result.paper && !result.paper.language) result.paper.language = targetLang;
    if (result.excerpt && !result.excerpt.language) result.excerpt.language = targetLang;
    state.extractedPreview = result;
    state.previewSelectedVocab = new Set((result.vocab || []).map((_, idx) => idx));
    state.extractStatus = '✓ 抽出完了！内容を確認して「ライブラリへ保存」を押してください。';
    showToast('学習モジュールの自動生成が完了しました！');
  } catch (err) {
    state.extractStatus = `エラー: ${err.message}`;
    showToast(err.message, 5000);
  } finally {
    state.isExtracting = false;
    render();
  }
}

async function handleSaveExtractedModule() {
  const res = state.extractedPreview;
  if (!res) return;
  const now = Date.now();
  const lang = res.paper?.language === 'ko' ? 'ko' : 'de';
  const paperId = `pap_pdf_${now}`;

  const paper = await savePaperItem({
    ...(res.paper || {}),
    id: paperId,
    language: lang,
    sourceType: 'pdf'
  });
  state.papers.unshift(paper);

  let savedExcerpt = null;
  if (res.excerpt && Array.isArray(res.excerpt.sentences) && res.excerpt.sentences.length) {
    savedExcerpt = await saveExcerptItem({
      ...res.excerpt,
      id: `exc_pdf_${now}`,
      language: lang,
      paperId,
      author: res.paper?.author || '',
      year: res.paper?.year || '',
      journal: res.paper?.journal || 'Uploaded PDF',
      discipline: res.paper?.discipline || 'Musicology / Humanities',
      sourceType: 'pdf'
    });
    state.excerpts.unshift(savedExcerpt);
  }

  const chosenVocab = (res.vocab || [])
    .filter((_, idx) => state.previewSelectedVocab.has(idx))
    .map((v, idx) => ({
      ...v,
      id: `voc_pdf_${now}_${idx}`,
      language: lang,
      paperId,
      sourceType: 'pdf'
    }));
  if (chosenVocab.length) {
    const savedV = await saveManyVocab(chosenVocab);
    state.vocab = [...savedV, ...state.vocab];
  }

  const grmNotes = res.grammarNotes || [];
  for (let i = 0; i < grmNotes.length; i++) {
    const g = grmNotes[i];
    const savedG = await saveGrammarItem({
      ...g,
      id: `grm_pdf_${now}_${i}`,
      language: lang,
      order: 100 + state.grammar.length + i,
      paperId,
      sourceType: 'pdf'
    });
    state.grammar.push(savedG);
  }

  state.extractedPreview = null;
  state.extractStatus = '';
  state.lang = lang;
  if (savedExcerpt) {
    state.selectedExcerptId = savedExcerpt.id;
    state.selectedSentenceIdx = 0;
  }
  showToast(`保存完了！（抜粋1件・語彙${chosenVocab.length}語・文法${grmNotes.length}件を追加）`, 4000);
  scheduleAutoSync();
  setView('reader');
}

/* ================= Global Event Delegation & Bootstrap ================= */
function setupGlobalListeners() {
  // Language switch buttons
  document.querySelectorAll('.lang-btn, .mobile-lang-btn').forEach((btn) => {
    btn.addEventListener('click', () => setLang(btn.dataset.lang));
  });

  // Nav & Tabbar
  document.querySelectorAll('.nav-item, .tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => setView(btn.dataset.view));
  });

  document.getElementById('settingsQuickBtn')?.addEventListener('click', () => setView('settings'));
  document.getElementById('syncQuickBtn')?.addEventListener('click', () => triggerCloudSync(true));
  window.scholiumTriggerSync = () => triggerCloudSync(true);

  let lastResumeSync = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.settings.autoSync && isSyncConfigured(state.settings)) {
      const now = Date.now();
      if (now - lastResumeSync > 30000) {
        lastResumeSync = now;
        triggerCloudSync(false);
      }
    }
  });

  // Theme toggles
  const toggleTheme = () => {
    const next = state.settings.theme === 'light' ? 'dark' : 'light';
    state.settings = saveSettings({ ...state.settings, theme: next });
    applyThemeAndPrefs();
    if (state.view === 'settings') render();
  };
  document.getElementById('themeToggleDesktop')?.addEventListener('click', toggleTheme);
  document.getElementById('themeToggleMobile')?.addEventListener('click', toggleTheme);

  // Quick font size cycle button (PC / iPad / iPhone)
  document.getElementById('fontSizeQuickBtn')?.addEventListener('click', () => {
    const scales = [1.0, 1.15, 1.3, 1.45];
    const curr = resolveEffectiveFontScale(state.settings);
    const idx = scales.findIndex((x) => Math.abs(x - curr) < 0.05);
    const next = scales[(idx + 1) % scales.length];
    state.settings = saveSettings({ ...state.settings, fontScale: next });
    applyThemeAndPrefs();
    showToast(`文字サイズ: ${Math.round(next * 100)}%`);
  });

  // Quick Focus / Simple View toggle button
  document.getElementById('densityQuickBtn')?.addEventListener('click', () => {
    const next = (state.settings.readingDensity || 'standard') === 'focus' ? 'standard' : 'focus';
    state.settings = saveSettings({ ...state.settings, readingDensity: next });
    applyThemeAndPrefs();
    showToast(next === 'focus' ? '◎ シンプル表示（情報を絞って見やすく）' : '▤ 標準表示（全情報を表示）');
  });

  // Quick audio speed cycle button
  document.getElementById('speedQuickBtn')?.addEventListener('click', () => {
    const speeds = [0.75, 0.9, 1.0, 1.15];
    const curr = Number(state.settings.ttsRate || 0.9);
    const nextIdx = (speeds.findIndex((x) => Math.abs(x - curr) < 0.06) + 1) % speeds.length;
    state.settings = saveSettings({ ...state.settings, ttsRate: speeds[nextIdx] });
    applyThemeAndPrefs();
    showToast(`音声読み上げ速度: ${speeds[nextIdx]}×`);
  });

  // Top-right explanation language switcher (Both / JA only / EN only)
  document.querySelectorAll('.exp-lang-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.expLang || 'both';
      state.settings = saveSettings({ ...state.settings, explanationLang: mode });
      applyThemeAndPrefs();
      const labels = {
        both: '解説表示: 日本語＋英語 (JA + EN)',
        ja: '解説表示: 日本語のみ (JA Only)',
        en: '解説表示: English Only (EN Only)'
      };
      showToast(labels[mode] || labels.both);
    });
  });

  // Modal backdrop close
  document.getElementById('modalBackdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'modalBackdrop') closeModal();
  });

  // Global delegated audio speak buttons (works everywhere including modals & tables!)
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-speak]');
    if (!btn) return;
    e.stopPropagation();
    const text = btn.dataset.speak;
    const lang = btn.dataset.speakLang || state.lang;
    const isTest = Boolean(btn.dataset.speakTest);
    btn.classList.add('speaking');
    speakText(text, lang, state.settings, {
      onSource: ({ fromCache, model, voice }) => {
        if (isTest) {
          showToast(
            fromCache
              ? `♪ キャッシュ済み OpenAI 音声 (${model} / ${voice}・課金ゼロ)`
              : `♪ OpenAI Neural 音声 (${model} / ${voice}) で生成・キャッシュ保存`
          );
          const lbl = document.getElementById('audioCacheStatsLabel');
          if (lbl) {
            getAudioCacheStats().then(({ count, bytes }) => {
              lbl.textContent = `${count} 件キャッシュ済み（約 ${(bytes / (1024 * 1024)).toFixed(2)} MB）`;
            });
          }
        }
      },
      onFallback: (err) => {
        showToast(`⚠ OpenAI音声エラー: ${err.message}（内蔵音声で再生）`, 4500);
      },
      onEnd: () => btn.classList.remove('speaking'),
      onError: () => btn.classList.remove('speaking')
    });
  });

  // Desktop keyboard shortcuts for SRS Flashcards & Reader
  document.addEventListener('keydown', (e) => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    if (e.key === 'Escape') closeModal();

    if (state.view === 'vocab' && state.vocabMode === 'srs') {
      const card = state.srsQueue[state.srsIndex];
      if (!card) return;
      if (e.code === 'Space') {
        e.preventDefault();
        state.srsFlipped = !state.srsFlipped;
        render();
      } else if (e.key.toLowerCase() === 'a') {
        speakText(card.term, card.language, state.settings);
      } else if (state.srsFlipped && ['1', '2', '3'].includes(e.key)) {
        handleSrsGrade(Number(e.key) - 1);
      }
    }
  });
}

async function init() {
  applyThemeAndPrefs();
  setupGlobalListeners();
  initVoices(() => {
    if (state.view === 'settings') render();
  });

  // Service Worker: only register on HTTPS PWA (never on localhost/SCHOLIUM.app where disk files are already local!)
  if ('serviceWorker' in navigator) {
    const isLocalDesktop = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
    if (isLocalDesktop) {
      navigator.serviceWorker
        .getRegistrations()
        .then((regs) => regs.forEach((r) => r.unregister()))
        .catch(() => {});
    } else {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  try {
    const data = await loadAllData();
    state.vocab = data.vocab;
    state.excerpts = data.excerpts;
    state.grammar = data.grammar;
    state.papers = data.papers;
    updateNavChrome();
    render();
    if (state.settings.autoSync && isSyncConfigured(state.settings)) {
      triggerCloudSync(false);
    }
  } catch (err) {
    const container = document.getElementById('viewContainer');
    if (container) {
      container.innerHTML = `<div class="view-inner"><div class="card"><h3>読み込みエラー</h3><p>${esc(err.message)}</p></div></div>`;
    }
  }
}

init();
