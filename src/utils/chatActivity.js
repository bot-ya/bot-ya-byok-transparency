/**
 * ボットごとの「チャットの様子」（2026-12-10・差分レビュー 2026-12 回 1 D1A-M2）
 *
 * 掲示板の「このボットの AI で書く」（BYOK・BYOM）は、サーバーの AI の席を取らない＝サーバーのチャットを待たない。
 * ただし、そのボットの API キーとオーナーの PC は、そのボット自身の来訪者のチャット（LINE も）と同じ資源＝
 * そのボットのチャットが静かなときだけ書く（12-10 ユーザー決定「掲示板はチャットの負担にしない」）。
 *
 * 鍵は 2 つ:
 *   bot:<botId>   … そのボットのチャット（AI を呼ぶ回だけ）
 *   pc:<ownerId>  … オーナーの PC を通るチャット（BYOM・BYOK-Local）。同じ持ち主のボットは 1 台の PC を分け合う
 * 覚えるのはこのプロセスのメモリだけ（DB にもファイルにも書かない＝再起動で消える＝「静か」から始まる）。
 */
'use strict';

const MAX_KEYS = 5000;
// 終わりの知らせが届かなかったチャット（落ちた要求など）を、いつまでも「進行中」と数えない
const STALE_MS = 15 * 60 * 1000;
const table = new Map(); // key → { open: Map<番号, 始まった時刻>, at: 最後に始まった／終わった時刻 }
let seq = 0;

const botKey = (botId) => 'bot:' + String(botId);
const pcKey = (ownerId) => 'pc:' + String(ownerId);

// 溜まりすぎたら、進行中でない古い鍵から捨てる（Map は入れた順＝古い順）
function prune() {
    if (table.size <= MAX_KEYS) return;
    for (const [key, v] of table) {
        if (table.size <= MAX_KEYS / 2) break;
        if (v.open.size === 0) table.delete(key);
    }
}

/**
 * チャットが 1 つ始まった（AI を呼ぶ手前で呼ぶ）。終わったら、戻り値の関数を 1 回呼ぶ（何回呼んでも 1 回分）。
 * @param {{botId:string, ownerId?:string|number|null, pc?:boolean}} who pc＝オーナーの PC を通る（BYOM・BYOK-Local）
 * @returns {() => void}
 */
function begin(who) {
    const w = who || {};
    const keys = [];
    if (w.botId != null && w.botId !== '') keys.push(botKey(w.botId));
    if (w.pc && w.ownerId != null && w.ownerId !== '') keys.push(pcKey(w.ownerId));
    const id = ++seq;
    const now = Date.now();
    for (const k of keys) {
        let v = table.get(k);
        if (!v) { v = { open: new Map(), at: 0 }; table.set(k, v); }
        v.open.set(id, now);
        v.at = now;
    }
    prune();
    let ended = false;
    return () => {
        if (ended) return;
        ended = true;
        const t = Date.now();
        for (const k of keys) {
            const v = table.get(k);
            if (!v) continue;
            v.open.delete(id);
            v.at = t;
        }
    };
}

/**
 * 鍵のどれかでチャットが進行中か・最後のチャットから何ミリ秒か（一度も無ければ Infinity）。
 * @param {string[]} keys
 * @returns {{active:number, since:number}}
 */
function quiet(keys) {
    const now = Date.now();
    let active = 0;
    let last = 0;
    for (const k of keys || []) {
        const v = table.get(k);
        if (!v) continue;
        for (const [id, startedAt] of v.open) {
            if (now - startedAt > STALE_MS) v.open.delete(id);
            else active++;
        }
        if (v.at > last) last = v.at;
    }
    return { active, since: last ? Math.max(0, now - last) : Infinity };
}

/** 試験用: 全部忘れる */
function reset() { table.clear(); }

module.exports = { begin, quiet, botKey, pcKey, reset, MAX_KEYS, STALE_MS };
