/**
 * SCHOLIUM AI Pipeline
 * Supports OpenAI API, Google Gemini API (including Native PDF inline_data),
 * and Custom OpenAI-compatible Endpoints.
 * Generates simultaneous Japanese + English scholarly study modules from PDFs or text.
 */

function parseJsonResponse(content) {
  if (typeof content === 'object' && content !== null) return content;
  const raw = String(content || '').trim();
  try {
    return JSON.parse(raw);
  } catch {
    const stripped = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
    try {
      return JSON.parse(stripped);
    } catch {
      const match = stripped.match(/\{[\s\S]*\}/);
      if (match) return JSON.parse(match[0]);
      throw new Error('AIから返されたJSONを解析できませんでした。モデル設定や入力長を確認してください。');
    }
  }
}

async function fetchJsonWithOptionalProxy(url, headers, body, useLocalProxy = false) {
  if (useLocalProxy) {
    const res = await fetch('/api/proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, headers, body })
    });
    return res;
  }
  return await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  });
}

async function callLLM({ settings, systemPrompt, userPrompt, pdfBase64 = null, jsonMode = true }) {
  const key = (settings.apiKey || '').trim();
  if (!key) {
    throw new Error('「設定」タブで API キーを設定してください。');
  }

  const provider = settings.provider || 'openai';

  if (provider === 'gemini') {
    const model = (settings.model || 'gemini-2.5-flash').trim();
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
    const parts = [];
    if (pdfBase64) {
      parts.push({
        inline_data: {
          mime_type: 'application/pdf',
          data: pdfBase64
        }
      });
    }
    parts.push({ text: userPrompt });

    const body = {
      system_instruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts }],
      ...(jsonMode ? { generationConfig: { responseMimeType: 'application/json' } } : {})
    };

    const res = await fetchJsonWithOptionalProxy(
      url,
      { 'Content-Type': 'application/json' },
      body,
      Boolean(settings.useLocalProxy)
    );

    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const errData = await res.json();
        if (errData?.error?.message) msg = errData.error.message;
      } catch {
        // ignore
      }
      throw new Error(`Gemini APIエラー: ${msg}`);
    }

    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim();
    if (!text) throw new Error('Gemini APIから有効な応答が得られませんでした。');
    return jsonMode ? parseJsonResponse(text) : text;
  }

  // OpenAI or Custom OpenAI-compatible
  const endpoint =
    provider === 'custom' && settings.customEndpoint
      ? settings.customEndpoint.trim()
      : 'https://api.openai.com/v1/chat/completions';
  const model = (settings.model || 'gpt-4o').trim();

  const body = {
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  };
  if (jsonMode) {
    body.response_format = { type: 'json_object' };
  }

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${key}`
  };

  let res = await fetchJsonWithOptionalProxy(endpoint, headers, body, Boolean(settings.useLocalProxy));
  if (!res.ok && res.status === 400) {
    const errText = await res.clone().text().catch(() => '');
    let retried = false;
    if (jsonMode && errText.includes('response_format')) {
      delete body.response_format;
      retried = true;
    }
    if (errText.includes('temperature') && 'temperature' in body) {
      delete body.temperature;
      retried = true;
    }
    if (errText.includes('system') && body.messages?.[0]?.role === 'system') {
      body.messages[0].role = 'developer';
      retried = true;
    }
    if (retried) {
      res = await fetchJsonWithOptionalProxy(endpoint, headers, body, Boolean(settings.useLocalProxy));
    }
  }

  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const errData = await res.json();
      if (errData?.error?.message) msg = errData.error.message;
    } catch {
      // ignore
    }
    throw new Error(`APIエラー: ${msg}`);
  }

  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content?.trim();
  if (!content) throw new Error('APIから有効な応答が得られませんでした。');
  return jsonMode ? parseJsonResponse(content) : content;
}

export async function testApiConnection(settings) {
  const res = await callLLM({
    settings,
    systemPrompt: 'Return strictly JSON {"ok": true, "message": "connected"}.',
    userPrompt: 'ping',
    jsonMode: true
  });
  return Boolean(res?.ok);
}

/**
 * Extracts a complete scholarly reading module (Paper metadata + Annotated Excerpt +
 * Musicology/Humanities & Academic Vocabulary + Grammar Notes) with SIMULTANEOUS JA + EN explanations.
 */
export async function extractModuleFromPaper({
  settings,
  language = 'de',
  sourceText = '',
  pdfBase64 = null,
  fileName = '',
  options = {}
}) {
  const langLabel = language === 'ko' ? 'Korean (한국어)' : 'German (Deutsch)';
  const sentenceCount = options.sentenceCount || 5;
  const vocabCount = options.vocabCount || 10;

  const systemPrompt = `You are a distinguished scholar in Musicology, Humanities, and Applied Academic Linguistics specializing in teaching ${langLabel} academic reading to a Japanese/English-bilingual university professor who forgot most beginner grammar and needs high-leverage scholarly decoding.

CRITICAL REQUIREMENT: Every single explanation, definition, nuance, grammar breakdown, and translation MUST include BOTH natural scholarly Japanese (日本語) AND clear academic English (English) simultaneously in their dedicated JSON fields (*Ja and *En).

${
  language === 'ko'
    ? 'For Korean entries: ALWAYS provide Hanja (漢字) for Sino-Korean words (e.g. "音樂美學"), Revised Romanization in "reading", and highlight Japanese-Korean structural/Hanja correspondences in explanations.'
    : 'For German entries: ALWAYS provide article + plural for nouns (e.g. "die Aufführungspraxis, (kein Pl.)") or principal parts for verbs (e.g. "auf·weisen, wies auf, aufgewiesen") in "reading", compound/morphological breakdown in "morphology", and unpack complex German syntax (Satzklammer, Partizipialattribute, Passiv, Konjunktiv I, Genitivketten) clearly.'
}

Return STRICTLY valid JSON matching this exact schema:
{
  "paper": {
    "language": "${language}",
    "title": "Original paper title in ${langLabel}",
    "titleJa": "日本語訳タイトル",
    "titleEn": "English translated title",
    "author": "Author name(s) if found, else 'Unknown Author'",
    "year": "YYYY or ''",
    "journal": "Journal or publication venue if found",
    "discipline": "Short discipline label e.g. 'Musikästhetik / 音楽美学' or '한국음악학 / Korean Musicology'",
    "summaryJa": "論文の主題と議論の簡潔な日本語要約（2〜3文）",
    "summaryEn": "Concise 2-3 sentence scholarly summary in English."
  },
  "excerpt": {
    "language": "${language}",
    "title": "Excerpt heading (original language)",
    "titleJa": "抜粋見出し（日本語）",
    "titleEn": "Excerpt heading (English)",
    "difficulty": "foundation | intermediate | advanced",
    "overviewJa": "この抜粋を読む際の構文・読解ポイント（日本語）",
    "overviewEn": "Key reading and structural focus for this excerpt (English).",
    "sentences": [
      {
        "text": "Exact verbatim sentence from the paper (choose ${sentenceCount} high-value consecutive or core sentences).",
        "translationJa": "正確で学術的な日本語訳",
        "translationEn": "Accurate scholarly English translation",
        "structureJa": "文構造・活用・格変化/助詞・修飾関係の丁寧な日本語解説（初級を忘れた研究者にも明快に）",
        "structureEn": "Clear English breakdown of syntax, inflection/conjugation, and clause structure.",
        "noteJa": "音楽学・人文学的な文脈や術語の補足（日本語）",
        "noteEn": "Musicological / humanities context note (English).",
        "glosses": [
          {
            "surface": "exact word/phrase as it appears in the sentence",
            "lemma": "dictionary form (e.g. infinitive or nominative singular)",
            "meta": "${language === 'ko' ? 'Hanja + POS e.g. 受容史 · 名詞' : 'Gender/Inflection e.g. f. Dat. Sg. / Part. II'}",
            "meaningJa": "簡潔な日本語訳",
            "meaningEn": "Concise English gloss"
          }
        ]
      }
    ]
  },
  "vocab": [
    {
      "language": "${language}",
      "category": "musicology | academic",
      "term": "Headword in ${langLabel}",
      "reading": "${language === 'ko' ? 'Revised Romanization' : 'Article + Plural or Verb principal parts'}",
      "hanja": "${language === 'ko' ? '漢字 (if Sino-Korean, else empty string)' : ''}",
      "morphology": "Word formation / compound breakdown or Hanja morpheme analysis (JA / EN)",
      "pos": "Noun / Verb / Adj. / Phrase",
      "level": "refresher | core | advanced",
      "tags": ["1-2 concise tags like 音楽美学, 分析, 論証, 研究動詞"],
      "meaningJa": "日本語での定義・訳語",
      "meaningEn": "English definition / scholarly equivalent",
      "nuanceJa": "論文中での使われ方や語法的注意点（日本語）",
      "nuanceEn": "Academic usage nuance and collocation notes (English)",
      "example": "Authentic or adapted academic example sentence from the paper",
      "exampleJa": "例文の日本語訳",
      "exampleEn": "English translation of the example"
    }
  ],
  "grammarNotes": [
    {
      "language": "${language}",
      "level": "academic",
      "title": "Grammar/Inflection pattern observed in this paper",
      "titleJa": "この論文に見られる重要文法・活用ポイント（日本語タイトル）",
      "titleEn": "Key Grammar / Inflection Pattern from This Paper (English title)",
      "summaryJa": "この構文・活用の仕組みと読解時の見抜き方（日本語）",
      "summaryEn": "How this grammatical/inflectional pattern works and how to spot it while reading (English).",
      "keyTipJa": "一目で解読するコツ（日本語）",
      "keyTipEn": "Quick decoding shortcut (English)",
      "examples": [
        {
          "text": "Example sentence from the paper",
          "highlight": "The target grammatical form inside the sentence",
          "ja": "日本語訳と短い構造メモ",
          "en": "English translation and brief structural note"
        }
      ]
    }
  ]
}

Extract ${vocabCount} vocabulary items (roughly half "musicology" domain terms and half "academic" core reading words/verbs/connectors) and 2-3 high-value "grammarNotes" grounded directly in the uploaded paper.`;

  const userPrompt = pdfBase64
    ? `Analyze the attached academic PDF file ("${fileName || 'paper.pdf'}") in ${langLabel}. Focus on the abstract, introduction, or core analytical section to build a complete study module with ${sentenceCount} richly annotated verbatim sentences, ${vocabCount} vocabulary items, and 2-3 grammar/inflection notes. Output strictly valid JSON.`
    : `Analyze the following academic paper text ("${fileName || 'Uploaded text'}") in ${langLabel}. Build a complete study module with ${sentenceCount} richly annotated verbatim sentences, ${vocabCount} vocabulary items, and 2-3 grammar/inflection notes. Output strictly valid JSON.\n\n=== SOURCE TEXT ===\n${sourceText}`;

  return await callLLM({
    settings,
    systemPrompt,
    userPrompt,
    pdfBase64,
    jsonMode: true
  });
}

export async function generateExtraExample({ settings, card }) {
  const langLabel = card.language === 'ko' ? 'Korean (한국어)' : 'German (Deutsch)';
  const systemPrompt = `You are a musicology & humanities ${langLabel} academic writing tutor. Return strictly JSON:
{
  "example": "A fresh, authentic scholarly sentence in ${langLabel} using the target word in a musicology or humanities context.",
  "exampleJa": "自然な学術日本語訳",
  "exampleEn": "Accurate scholarly English translation"
}`;
  const prevList = [card.example, ...(card.extraExamples || []).map((e) => e.example)].filter(Boolean);
  const prevText = prevList.length ? prevList.map((s, i) => `${i + 1}. ${s}`).join('\n') : 'none';
  const userPrompt = `Word: ${card.term} (${card.reading || ''} ${card.hanja || ''})\nMeaning (JA): ${card.meaningJa}\nMeaning (EN): ${card.meaningEn}\nExisting examples to avoid repeating (write a distinctly new context/sentence):\n${prevText}`;
  return await callLLM({ settings, systemPrompt, userPrompt, jsonMode: true });
}
