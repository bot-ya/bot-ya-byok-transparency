/**
 * BYOK-Local transparency excerpt of src/utils/connectorHub.js
 *
 * connectorHub.js is the server-side hub for the reverse-WebSocket connector
 * (the "接続アプリ" running on the bot owner's machine). This excerpt shows the
 * BYOK-Local (fully local key) relay functions only:
 *
 *   - What the server SENDS to the connector for a cloud chat: a fixed semantic
 *     schema {kind:'cloud_chat', provider, model, messages, systemPrompt, options}.
 *     There is no field for a URL, path, headers or key — the server cannot express
 *     "send this somewhere else" even if fully compromised. The connector builds the
 *     entire HTTP request from its own hardcoded provider table and its locally
 *     stored key (see connector/bot-ya-connector.js — the exact source of the
 *     distributed connector app).
 *   - What the server RECEIVES back: text chunks, and a final usage object
 *     (meta.raw) used only for the owner's quota tracking. The key never comes back.
 *   - What a VISITOR sees when the relay fails (2026-12-17): the connector's error text is
 *     written on the owner's machine (it can carry the provider's raw error — an organisation id,
 *     the last characters of a key — and a hand-written client could send anything). The server
 *     passes it to the visitor only when the WHOLE text matches one of a few fixed guidance
 *     messages (visitorSafeError); anything else becomes one fixed sentence. The raw text stays
 *     in the server log and on the owner's own connector window.
 *   - What the server ACCEPTS as reply text (2026-12-17): strings only (connectorText). A text
 *     chunk or a final text that is an object, a number or an array is not passed on to the
 *     visitor (the stream relay applies the same rule to each chunk). When the connector reports
 *     a failure without an error text, the server builds the reason itself
 *     (connectorFailureReason); it goes to the server log and through visitorSafeError, so a
 *     visitor still sees only a fixed guidance message.
 *
 * Omitted from the original connectorHub.js:
 *   - WS server bootstrap / device-token authentication / keepalive & liveness
 *   - the Ollama (BYOM) relay functions (no cloud key involved)
 *
 * Read-only — this file does NOT run as-is. See README.md.
 */

// オーナーの接続アプリが未接続のとき、チャット/LINE に返す文言。
// platform モデルへ勝手にフォールバックしない（オーナーが選んでいない AI へ繋がない）。
const BYOK_LOCAL_OFFLINE_MESSAGE = 'このボットは現在オフラインです。AI への接続を担うオーナーの接続アプリが起動していない可能性があります。しばらくしてから、もう一度お試しください。';

// --- コネクタ経由の失敗の文を、来訪者に見せてよい形にする（差分レビュー 2026-12 回 3 D3C-M2・M3）---
// コネクタの err／res の error は、オーナーの PC が決める文字列（正規の接続アプリでも、上流＝クラウド・Ollama の生の文が入る＝
// 組織 ID・鍵の末尾・PC の中のパス。同じ形の WebSocket の客を自分で書けば、何でも書ける）。来訪者の画面と応答には、下の表に
// 当たる決まった案内文だけを通し、ほかは決まり文にする（生の文はサーバーのログと、オーナーの PC の接続アプリの画面に出る）。
// 表は「文の全体」で合わせる（前後に何かを足した文は通さない）・長さを先に見る。
const CONNECTOR_FALLBACK_MESSAGE = 'このボットの AI から応答を受け取れませんでした。しばらくしてからもう一度お試しください。';
const VISITOR_SAFE_MAX = 160;
const CONNECTOR_PREFIX_RE = /^(?:BYOM|BYOK-Local) connector: /;
const VISITOR_SAFE_PATTERNS = [
    /^コネクタが接続されていません（オーナーのマシンがオフライン）$/,
    /^コネクタ応答タイムアウト（\d{1,5}秒）$/,
    /^このマシンに (?:google|openai|anthropic|grok|deepseek|qwen) の API キーが保存されていません。管理画面の BYOK タブでキーを保存してください。$/,
    /^このマシンのクラウド中継レート上限（\d{1,5}回\/分）に達しました。少し待ってから再度お試しください。$/,
    /^AI からの応答が途中で止まりました。もう一度お試しください。$/ // コネクタ 1.3.0〜（見張りが切ったとき）
];
function visitorSafeError(text) {
    if (typeof text !== 'string' || text.length > VISITOR_SAFE_MAX) return CONNECTOR_FALLBACK_MESSAGE;
    const s = text.replace(CONNECTOR_PREFIX_RE, '');
    return VISITOR_SAFE_PATTERNS.some((re) => re.test(s)) ? s : CONNECTOR_FALLBACK_MESSAGE;
}

// --- コネクタが送ってくる値の形（2026-12-17 差分レビュー 回 3 の束 4）---
// 回答の文字は文字列だけを通す（D3C-L8）。chunk の data と res の content は、オーナーの PC が決める値＝オブジェクト・数・配列を
// そのまま積むと、来訪者の応答に {"chunk":{"a":1}}／{"text":{…}} の形で載った（サーバーは落ちないが、画面が壊れる）。
function connectorText(v) {
    return typeof v === 'string' && v ? v : null;
}
// ストリームでない道で、コネクタが「失敗」と返したときの理由（D3C-L7）。接続アプリは、オーナーの PC の Ollama が 4xx／5xx を返すと
// ok:false・status・data だけを返し、error を付けない＝以前はサーバーの記録が「BYOM connector: undefined」になり、原因（モデルが無い等）が
// 消えていた。この文はログと来訪者向けの絞り込み（visitorSafeError）にだけ渡る＝来訪者には決まった案内文しか出ない。
const CONNECTOR_REASON_MAX = 300;
function connectorFailureReason(res) {
    if (res && typeof res.error === 'string' && res.error) return res.error;
    if (res && typeof res.status === 'number' && res.status >= 400) {
        let body = '';
        try { body = typeof res.data === 'string' ? res.data : (JSON.stringify(res.data) || ''); } catch (_) { body = ''; }
        return `Ollama ${res.status}: ${body.slice(0, CONNECTOR_REASON_MAX)}`;
    }
    return '理由の無い失敗（接続アプリが error を返さなかった）';
}

// ==========================================================================
// BYOK-Local（完全ローカル鍵）: クラウドチャットのコネクタ中継
// --------------------------------------------------------------------------
// キーはオーナー機のコネクタにのみ保存されている。サーバーは意味論スキーマ
// {kind:'cloud_chat', provider, model, messages, systemPrompt, options} だけを送り、
// URL・ヘッダー・パスは一切送らない（コネクタ側の固定プロバイダー表が組み立てる＝
// 汎用プロキシ禁止。サーバーが侵害されてもキー窃取・任意URL送信は構造的に不可）。
// ==========================================================================

function buildCloudChatPayload(provider, model, messages, systemPrompt, options) {
    return { kind: 'cloud_chat', provider, model, messages, systemPrompt, options: options || {} };
}

// フェイルソフト（2026-08-20）: 旧コネクタ（<1.2.0）は Gemini 3 系に thinkingBudget:0 を
// 送って 400 invalid argument になるため、その組み合わせのときだけ speedPriority を落とし
// 「速度優先が効かないが動く」に倒す。Gemini 2.x は旧コネクタでも正しく動くので落とさない。
// コネクタのバージョンは WS 接続ヘッダー x-botya-connector-version の申告値
// （getConnectorVersion — 本体参照）。逆方向は無い: サーバーがコネクタへコードや
// 設定を配る自動更新はしない（侵害されたサーバーがコネクタの挙動を書き換えられない、
// という BYOK-Local の構造保証を守る）。更新は常にオーナー自身の再ダウンロード。
const SPEED_PRIORITY_GEMINI3_MIN_VERSION = '1.2.0';
// 同じ形の 2 つ目（2026-12-01）: 1.2.0 のコネクタは、3 系以降の Pro 以外に thinkingLevel 'minimal' を送る。
// gemini-3.8-flash と Gemini 4（gemini-4-*）は minimal を受け付けない（公式の表＝low から）。
// 新しい世代（3.7 以降・4 以降）に low を送るのは 1.3.0 のコネクタから（コネクタの speedThinkingConfig を
// その形にそろえてから版を上げる）。それより古いコネクタには speedPriority を渡さない。
// Pro は 1.2.0 でも low を送るので落とさない。サーバーがここで変えられるのは「options から
// speedPriority を外す」ことだけ＝宛先・ヘッダー・キーには触れない（スキーマは上のとおり）。
const SPEED_PRIORITY_LOW_ONLY_MIN_VERSION = '1.3.0';
// この (provider, model) の組で speedPriority を渡してよいコネクタの最小の版。
// null＝版を問わない（Gemini 以外・2.x・版の読めない型番）。
function speedPriorityMinVersion(provider, model) {
    if (provider !== 'google') return null;
    const gen = /^gemini-(\d+)(?:\.(\d+))?/.exec(String(model || '').trim());
    if (!gen) return null;
    const major = parseInt(gen[1], 10);
    const minor = gen[2] ? parseInt(gen[2], 10) : 0;
    if (major < 3) return null;
    const lowOnly = (major >= 4 || minor >= 7) && !/pro/i.test(String(model));
    return lowOnly ? SPEED_PRIORITY_LOW_ONLY_MIN_VERSION : SPEED_PRIORITY_GEMINI3_MIN_VERSION;
}
function shouldSuppressSpeedPriority(version, provider, model) {
    const min = speedPriorityMinVersion(provider, model);
    return !!min && !versionAtLeast(version, min);
}
function gateCloudOptions(ownerId, provider, model, options) {
    const opts = options || {};
    if (!opts.speedPriority) return opts;
    const version = getConnectorVersion(ownerId);
    if (!shouldSuppressSpeedPriority(version, provider, model)) return opts;
    console.log(`[connectorHub] speedPriority suppressed: connector ${version || 'legacy'} < ${speedPriorityMinVersion(provider, model)} for ${model} (owner=${ownerId})`);
    const gated = { ...opts };
    delete gated.speedPriority;
    return gated;
}

// 非ストリーム版（LINE 等）。返却形は utils/ai.js の call 系と同じ {status, data:{text, raw, error}}。
// raw にはコネクタが集めた usage（extractTokenUsage が読む形状）が入る。
// forwardToConnector は「接続中の WS へ payload を送り、res フレームを待つ」共通機構（本体参照）。
async function callCloudViaConnector(ownerId, provider, model, messages, systemPrompt, options) {
    const res = await forwardToConnector(
        ownerId,
        buildCloudChatPayload(provider, model, messages, systemPrompt,
            gateCloudOptions(ownerId, provider, model, options)),
        FIRST_RESPONSE_TIMEOUT_MS
    );
    if (!res.ok) {
        // connector: true＝chat.js は、この結果の文を来訪者へそのまま返さない（visitorSafeError を通す）
        return { status: 502, connector: true, data: { text: null, error: { message: `BYOK-Local connector: ${connectorFailureReason(res)}` }, raw: null } };
    }
    const data = res.data || {};
    return { status: 200, data: { text: connectorText(data.text), raw: data.raw || null, error: null } };
}

// ストリーム版。返却形は utils/ai.js のクラウドストリームアダプターと同じ
// { status: 200, stream: AsyncGenerator<string>, meta: { raw } }（chat.js が対称に扱える）。
// meta.raw はストリーム完走後に usage 入りの最終 raw が入る（quota 集計用）。
// relayStreamViaConnector は「chunk フレームのテキスト片を yield し、end フレームの
// meta.raw を meta へ書き込む」共通機構（本体参照。BYOM の Ollama 中継と同じ配管）。
function streamCloudViaConnector(ownerId, provider, model, messages, systemPrompt, options) {
    const meta = { raw: null };
    const stream = relayStreamViaConnector(
        ownerId,
        buildCloudChatPayload(provider, model, messages, systemPrompt,
            gateCloudOptions(ownerId, provider, model, options)),
        meta
    );
    return { status: 200, stream, meta };
}

module.exports = {
    callCloudViaConnector,
    streamCloudViaConnector,
    BYOK_LOCAL_OFFLINE_MESSAGE,
    visitorSafeError,
    CONNECTOR_FALLBACK_MESSAGE,
    connectorText,
    connectorFailureReason
};
