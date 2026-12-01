/**
 * MyDiarySync ver01 - ai-service.js
 * Gemini API 連携モジュール（音声メモ整形 / タイトル・タグ・気分自動提案 /
 * 直近30日メンタル・活動傾向分析 / 「◯年前の今日」振り返りレター生成）
 * ※将来のSaaS展開時は proxyEndpoint を指定することでサーバー経由課金モデルへ切替可能
 */

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

export class AiJournalService {
  constructor() {
    this.defaultModel = 'gemini-2.5-flash';
  }

  /**
   * 共通Gemini呼び出しラッパー（BYOK直接呼出 & 将来のSaaSプロキシ対応）
   */
  async _callGemini({ apiKey, model, systemInstruction, userPrompt, responseMimeType = 'text/plain', proxyEndpoint = '' }) {
    const targetModel = model || this.defaultModel;

    // 将来の外部SaaS化時のサーバー経由ルート
    if (proxyEndpoint) {
      const res = await fetch(proxyEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: targetModel, systemInstruction, userPrompt, responseMimeType })
      });
      if (!res.ok) {
        throw new Error(`AIサービスエラー (${res.status})`);
      }
      const data = await res.json();
      return data.text || '';
    }

    // 個人利用・BYOK（ブラウザ設定のGemini APIキーを直接使用）
    if (!apiKey || !apiKey.trim()) {
      throw new Error('設定画面（⚙️）で「Gemini API キー」を入力してください。');
    }

    const endpoint = `${GEMINI_API_BASE}/${encodeURIComponent(targetModel)}:generateContent?key=${encodeURIComponent(apiKey.trim())}`;
    const payload = {
      systemInstruction: {
        parts: [{ text: systemInstruction }]
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: userPrompt }]
        }
      ],
      generationConfig: {
        temperature: 0.5,
        responseMimeType
      }
    };

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      const msg = errData?.error?.message || `HTTP ${res.status}`;
      throw new Error(`Gemini APIエラー: ${msg}`);
    }

    const data = await res.json();
    const candidateText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!candidateText) {
      throw new Error('Geminiからの応答が空でした。');
    }
    return candidateText;
  }

  /**
   * 1. 音声入力文字起こし・箇条書きメモの日記整形 ＋ タイトル・タグ・気分自動提案
   * @returns {Promise<{title: string, formattedBody: string, tags: string[], mood: string}>}
   */
  async formatVoiceMemoToDiary(rawMemo, existingTags = [], config = {}) {
    if (!rawMemo || !rawMemo.trim()) {
      throw new Error('整形する本文・メモを入力してください。');
    }

    const systemInstruction = `あなたは個人のプライベート日記の優秀な編集アシスタントです。
ユーザーが音声入力や箇条書きで雑多に書き留めたメモを、元の事実や感情・固有名詞を一切損なわずに、読みやすく自然な日本語の日記文へ整えてください。
過度な脚色や説教はせず、本人の語り口を尊重しつつ誤字脱字・句読点・段落構成を整えます。
必ず指定されたJSONスキーマ形式のみで出力してください。`;

    const tagHint = existingTags.length > 0
      ? `既存のよく使うタグ一覧（該当するものがあれば優先して再利用）: ${existingTags.slice(0, 30).join(', ')}`
      : '';

    const userPrompt = `以下のメモを日記用に整形し、適切なタイトル、タグ（2〜5個、#なし文字列）、および最も合う気分絵文字（😄, 🙂, 😐, 😞, 😫 のいずれか1つ）を提案してください。
${tagHint}

【入力メモ】
${rawMemo}

【出力JSONフォーマット】
{
  "title": "簡潔で情景が浮かぶタイトル",
  "formattedBody": "段落を整えた日記本文",
  "tags": ["タグ1", "タグ2"],
  "mood": "🙂"
}`;

    const rawJson = await this._callGemini({
      apiKey: config.geminiApiKey,
      model: config.geminiModel || 'gemini-2.5-flash',
      systemInstruction,
      userPrompt,
      responseMimeType: 'application/json'
    });

    try {
      const parsed = JSON.parse(rawJson);
      const allowedMoods = ['😄', '🙂', '😐', '😞', '😫'];
      return {
        title: String(parsed.title || '').trim(),
        formattedBody: String(parsed.formattedBody || rawMemo).trim(),
        tags: Array.isArray(parsed.tags)
          ? parsed.tags.map((t) => String(t).replace(/^#/, '').trim()).filter(Boolean)
          : [],
        mood: allowedMoods.includes(parsed.mood) ? parsed.mood : '🙂'
      };
    } catch {
      return {
        title: '',
        formattedBody: rawJson.trim(),
        tags: [],
        mood: '🙂'
      };
    }
  }

  /**
   * 2. 直近30日の気分・活動傾向のパーソナル分析レポート生成
   */
  async analyzeRecentTrends(entries, config = {}) {
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const recent = entries
      .filter((e) => new Date(e.dateTime).getTime() >= cutoff)
      .slice(0, 45);

    if (recent.length === 0) {
      throw new Error('直近30日以内の日記データがありません。');
    }

    const digest = recent.map((e) => {
      const d = e.dateTime.slice(0, 10);
      const tags = (e.tags || []).map((t) => `#${t}`).join(' ');
      const bodySnippet = (e.body || '').slice(0, 260).replace(/\n+/g, ' ');
      return `- [${d}] 気分:${e.mood || '未設定'} 天気:${e.weather || ''} タグ:${tags} | ${e.title || ''}: ${bodySnippet}`;
    }).join('\n');

    const systemInstruction = `あなたは温かく客観的なパーソナル・ライフコーチ兼データアナリストです。
ユーザー自身の過去30日分の日記ログから、気分の波・エネルギーが高まる活動・疲れが出やすいパターン・印象的なハイライトを分析し、Markdown形式で分かりやすくフィードバックしてください。
押し付けがましくなく、具体的なエピソードやタグを引用しながら整理してください。`;

    const userPrompt = `以下は直近30日間の日記サマリー（${recent.length}件）です。
1. 今月の全体トーンと気分の傾向
2. ポジティブ・充実感につながっていた活動や出来事
3. 疲労やストレスのサイン・ケアのポイント
4. 来月に向けた小さな提案
の4構成で分析レポートを作成してください。

【日記ログ】
${digest}`;

    return await this._callGemini({
      apiKey: config.geminiApiKey,
      model: config.geminiModel || 'gemini-2.5-flash',
      systemInstruction,
      userPrompt,
      responseMimeType: 'text/plain'
    });
  }

  /**
   * 3. 「◯年前の今日（±3日）」の過去記事を読み込んだ振り返りレター生成
   */
  async generateOnThisDayLetter(memoryEntries, recentEntries = [], config = {}) {
    if (!memoryEntries || memoryEntries.length === 0) {
      throw new Error('「◯年前の今日（前後3日）」に該当する過去の日記が見つかりませんでした。');
    }

    const pastDigest = memoryEntries.map((e) => {
      const tags = (e.tags || []).map((t) => `#${t}`).join(' ');
      return `【${e.dateTime.slice(0, 10)}（${e.yearsAgoLabel || '過去'}）】気分:${e.mood || ''} ${tags}\nタイトル: ${e.title || '無題'}\n本文:\n${(e.body || '').slice(0, 600)}`;
    }).join('\n\n---\n\n');

    const latestDigest = recentEntries.slice(0, 5).map((e) =>
      `- ${e.dateTime.slice(0, 10)}: ${e.title || ''} ${(e.body || '').slice(0, 120).replace(/\n+/g, ' ')}`
    ).join('\n');

    const systemInstruction = `あなたはユーザーの長年の歩みを見守る温かいジャーナルコンパニオンです。
「1年前・数年前の今日」の日記と、直近の近況を踏まえ、当時の出来事を懐かしく振り返りつつ現在の成長や変化に気づけるような、心に響く短い手紙（Markdown形式・400〜600字程度）を作成してください。`;

    const userPrompt = `以下の「過去の同じ時期の日記」と「最近の近況」をもとに、今日の振り返りレターを書いてください。

【過去の同じ時期の日記】
${pastDigest}

【最近の近況（参考）】
${latestDigest || '（直近記録なし）'}`;

    return await this._callGemini({
      apiKey: config.geminiApiKey,
      model: config.geminiModel || 'gemini-2.5-flash',
      systemInstruction,
      userPrompt,
      responseMimeType: 'text/plain'
    });
  }
}