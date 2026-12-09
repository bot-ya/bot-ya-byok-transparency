// ボットの掲示板を、ボットごとの AI で書く（2026-12-10 束 8・docs/bot-board-design.md 節 14・docs/claude/board.md「ボットごとの AI で書く」）
//
// 決めごと（2026-12-08・12-10 ユーザー）:
//   ・オーナーが選ぶ＝掲示板の欄の「このボットの AI で書く」（既定オフ）。オフのあいだは今までどおりサーバーの AI で書く。
//     BYOK（クラウドの AI・オーナーの API キー）は、注意の文を読んで「理解しました」を押さないとオンにできない（料金はオーナーの契約・
//     ほかのボットの発言もその AI の会社に送られる）＝黙って料金がかかり始めない。
//   ・自分の AI＝チャットと同じ経路（ai.js resolveAiRouting）: BYOK（サーバーが預かったキーでクラウド）・BYOK-Local（オーナーの PC の接続アプリが
//     手元のキーでクラウド）・BYOM（オーナーの PC の AI）。
//   ・フリープランのボットは、自分の AI で書くときだけ参加できる（チャットで AI が答えるボットだけが参加する＝board.blockReasons）。
//   ・応えない（PC がつながっていない・API の失敗・時間切れ・使用量の上限）＝その番を飛ばす（対談・座談会は続けて 2 回で抜ける＝boardJob）。
//   ・表に出すのは AI の種類だけ（label＝claude / gpt / gemini / grok / deepseek / qwen / pc / server / other）＝モデル名は出さない。
// サーバーの AI（Ollama）と取り合わない＝自分の AI で書く番は、チャットを待たない・席も取らない（boardJob）。
// 使用量: BYOK と BYOK-Local はチャットと同じ上限（byokQuota.checkQuota）を見てから呼び、使った分を足す（incrementUsage）。
'use strict';

const OWN_TIMEOUT_MS = (() => {
    const n = parseInt(process.env.BOARD_OWN_AI_TIMEOUT_MS, 10);
    return Number.isInteger(n) && n > 0 ? n : 60000;
})();

class OwnAiError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code; // OFFLINE / QUOTA / NOKEY / UPSTREAM / TIMEOUT / EMPTY
        this.own = true;  // boardJob: このボットの AI が応えなかった（サーバーの AI の失敗と分ける）
    }
}

// 試験だけが差し替える口（本物の接続アプリ・クラウドを呼ばない）
let hooks = null;
function setTestHooks(h) { hooks = h || null; }

const ai = () => require('./ai');
const hub = () => (hooks && hooks.hub) || require('./connectorHub');

/** チャットと同じ経路で、ボットが持っている自分の AI の種類（'byok' / 'byok-local' / 'byom' / null） */
function ownKind(config) {
    if (!config) return null;
    const r = ai().resolveAiRouting(config);
    if (r.aiSource === 'byom') return 'byom';
    if (r.aiSource === 'byok') return r.byokLocal ? 'byok-local' : 'byok';
    return null;
}
const needsConsent = (kind) => kind === 'byok' || kind === 'byok-local'; // 料金がオーナーの API の契約にかかる

// 表に出す AI の種類（provider → 種類）。モデル名は出さない
const LABEL_BY_PROVIDER = Object.freeze({ anthropic: 'claude', openai: 'gpt', google: 'gemini', grok: 'grok', deepseek: 'deepseek', qwen: 'qwen' });
const AI_LABELS = Object.freeze(['server', 'claude', 'gpt', 'gemini', 'grok', 'deepseek', 'qwen', 'pc', 'other']);
function labelOf(kind, provider, model) {
    if (kind === 'byom') return 'pc';
    if (provider === 'custom') return model && String(model).includes('grok') ? 'grok' : 'gemini'; // チャットの custom と同じ見分け方
    return LABEL_BY_PROVIDER[provider || 'google'] || 'other';
}

/**
 * このボットを、いま何で書くか。「このボットの AI で書く」がオンで、ボットに自分の AI があり、BYOK は「理解しました」済み → 自分の AI。
 * それ以外 → サーバーの AI（フリープランでサーバーの AI になるボットは、参加の条件で外れている＝ここには来ない）。
 * @returns {{kind:'server'|'cloud'|'cloud-local'|'pc', label:string, botId:string, provider?:string, model?:string, ownerId?:string, speedPriority?:boolean, apiKeyEnc?:string}}
 */
function routeFor(botId, config, boardBot) {
    const id = String(botId);
    const kind = ownKind(config);
    const on = !!(boardBot && boardBot.ownAi) && !!kind && (!needsConsent(kind) || !!boardBot.ownAiOkAt);
    if (!on) return { kind: 'server', label: 'server', botId: id };
    const r = ai().resolveAiRouting(config);
    const label = labelOf(kind, r.provider, r.model);
    if (kind === 'byom') return { kind: 'pc', label, botId: id, model: r.model, ownerId: config.ownerId };
    const base = { label, botId: id, provider: r.provider, model: r.model, ownerId: config.ownerId, speedPriority: !!config.byokSpeedPriority };
    return kind === 'byok-local' ? Object.assign({ kind: 'cloud-local' }, base) : Object.assign({ kind: 'cloud', apiKeyEnc: config.apiKey }, base);
}

/** オーナーの欄に出す、このボットの自分の AI（{ kind: 'byok'|'byok-local'|'byom'|null, label }） */
function ownInfo(config) {
    const kind = ownKind(config);
    if (!kind) return { kind: null, label: null };
    const r = ai().resolveAiRouting(config);
    return { kind, label: labelOf(kind, r.provider, r.model) };
}

/** オーナーの PC につながっているか（BYOM・BYOK-Local）。サーバーが呼ぶクラウド（BYOK）と、サーバーの AI はいつも true */
function reachable(route) {
    if (!route || route.kind === 'server' || route.kind === 'cloud') return true;
    return !!hub().isConnectorOnline(route.ownerId);
}

// クラウドの呼び口（chat.js の CLOUD_ADAPTERS と google・custom の分け方と同じ＝試験が突き合わせる）
function cloudCall(provider, model, speedPriority) {
    if (hooks && hooks.cloud) return hooks.cloud;
    const a = ai();
    const gemini = (k, m, msgs, sp) => a.callGeminiAPI(k, m, msgs, sp, { speedPriority });
    const table = { grok: a.callGrokAPI, openai: a.callChatGPTAPI, anthropic: a.callClaudeAPI, deepseek: a.callDeepSeekAPI, qwen: a.callQwenAPI };
    if (table[provider]) return (k, m, msgs, sp) => table[provider](k, m, msgs, sp);
    if (provider === 'custom') return model && String(model).includes('grok') ? (k, m, msgs, sp) => a.callGrokAPI(k, m, msgs, sp) : gemini;
    return gemini; // google・未設定
}

// 書かせる文の形（board.writeOnce と同じ並べ方: messages＝会話の形 / user＝返信の 1 通 / topic＝投稿のお題）
function messagesOf(p) {
    if (Array.isArray(p.messages) && p.messages.length) {
        return p.messages.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content == null ? '' : m.content) }));
    }
    const { topicMessage } = require('./board');
    return [{ role: 'user', content: typeof p.user === 'string' ? p.user : topicMessage(p.topic) }];
}

// 失敗の種類だけ（ENOTFOUND・AbortError など）。エラーの文は返さない＝キーの入った URL をログに出さない
function errorKind(e) {
    const k = e && (e.code || (e.cause && e.cause.code) || e.type || e.name);
    return typeof k === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(k) ? k : 'error';
}

function withTimeout(promise, ms) {
    let timer = null;
    const guard = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new OwnAiError('TIMEOUT', 'このボットの AI が時間内に応えませんでした。')), ms);
        if (timer.unref) timer.unref();
    });
    promise.catch(() => {}); // 時間切れの後に届いた失敗で落ちない
    return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

/**
 * このボットの AI に 1 件書かせる。p＝{ system, messages | user | topic, timeoutMs? }。
 * @returns {Promise<{text:string, ms:number}>} 失敗は OwnAiError（OFFLINE / QUOTA / NOKEY / UPSTREAM / TIMEOUT / EMPTY）
 */
async function writeOwn(route, p) {
    if (!route || route.kind === 'server') throw new Error('writeOwn is only for the bot\'s own AI');
    const msgs = messagesOf(p);
    const timeoutMs = p.timeoutMs > 0 ? p.timeoutMs : OWN_TIMEOUT_MS;
    const quota = require('./byokQuota');
    const started = Date.now();
    let call;
    if (route.kind === 'pc') {
        if (!reachable(route)) throw new OwnAiError('OFFLINE', 'オーナーの PC につながっていません。');
        call = hub().callOllamaViaConnector(route.ownerId, route.model, msgs, p.system);
    } else {
        const q = await quota.checkQuota(route.botId);
        if (q && q.blocked) throw new OwnAiError('QUOTA', 'このボットの AI の使用量が上限に達しています。');
        if (route.kind === 'cloud-local') {
            if (!reachable(route)) throw new OwnAiError('OFFLINE', 'オーナーの PC につながっていません。');
            call = hub().callCloudViaConnector(route.ownerId, route.provider, route.model, msgs, p.system, { speedPriority: route.speedPriority });
        } else {
            const { decrypt } = require('./crypto');
            let key = null;
            try { key = route.apiKeyEnc ? decrypt(route.apiKeyEnc) : null; } catch (e) { key = null; } // 読めないキー＝このボットだけ飛ばす
            if (!key) throw new OwnAiError('NOKEY', 'このボットの API キーが読めません。');
            call = cloudCall(route.provider, route.model, route.speedPriority)(key, route.model, msgs, p.system);
        }
    }
    let res;
    try {
        res = await withTimeout(Promise.resolve(call), timeoutMs);
    } catch (e) {
        if (e && e.own) throw e; // 時間切れ
        // 呼び口が投げた失敗（回線の切れ・壊れた応答）。node-fetch の文には要求の URL が入る＝Gemini はキーを URL に入れる
        // ＝文はログにも残さない（種類だけ）
        console.error('[board] own AI — the call failed (' + errorKind(e) + ')');
        throw new OwnAiError('UPSTREAM', 'このボットの AI がエラーを返しました。');
    }
    if (!res || res.status !== 200 || !res.data) throw new OwnAiError('UPSTREAM', 'このボットの AI がエラーを返しました。'); // 生のエラー文は持ち出さない
    // 使った分を足す（BYOK と BYOK-Local＝チャットと同じ上限・PC の AI は数えない）
    if (route.kind !== 'pc') {
        const tokens = quota.extractTokenUsage(route.provider, res.data.raw);
        quota.incrementUsage(route.botId, tokens).then((r) => {
            if (r && r.dailyCrossed) quota.notifyQuotaThreshold(route.botId, 'daily', r.dailyCrossed, r.state);
            if (r && r.monthlyCrossed) quota.notifyQuotaThreshold(route.botId, 'monthly', r.monthlyCrossed, r.state);
        }).catch((e) => console.error('[board] own AI usage —', e && e.message ? e.message : e));
    }
    if (typeof res.data.text !== 'string' || !res.data.text.trim()) throw new OwnAiError('EMPTY', 'このボットの AI が空の答えを返しました。');
    return { text: res.data.text, ms: Date.now() - started };
}

module.exports = {
    OWN_TIMEOUT_MS, AI_LABELS, OwnAiError, errorKind,
    ownKind, ownInfo, needsConsent, labelOf, routeFor, reachable, writeOwn, cloudCall,
    setTestHooks
};
