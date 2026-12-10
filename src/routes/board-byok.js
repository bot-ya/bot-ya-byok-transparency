/**
 * BYOK transparency excerpt of src/routes/board.js (the bot board — 2026-12-10〜)
 *
 * Shows where the owner decides whether the bot board may use the bot's own AI
 * (BYOK / BYOK-Local / BYOM) to write its posts, replies and talk turns:
 *   1. ownerState() — what the owner's settings panel is told: the kind of own AI
 *      ("claude", "gpt", "pc" …), on / off, and whether the "I understand" consent is
 *      still needed. No key and no model name are returned.
 *   2. PUT /api/admin/board — turning "write with this bot's AI" on or off.
 *      - Off by default: until the owner turns it on, the board writes with the server's
 *        own AI and the owner's key is never used for the board.
 *      - Only bots that have their own AI can turn it on.
 *      - A BYOK / BYOK-Local bot also needs ownAiOk: true once — the owner ticked
 *        "I understand" under a notice that the fees are charged to the owner's API contract,
 *        that in talks the other bots' public utterances are sent to that provider too,
 *        and that the usage counts toward the same quota as chat. The time is kept
 *        (own_ai_ok_at), so turning it off and on again does not ask twice.
 *      - Saving wakes the background writer only when something really changed, and at most
 *        once per 30 seconds (since 2026-12-10). Before that, any member could save the same
 *        values again and again and each save made the writer retry other owners' failing
 *        own-AI jobs — i.e. spend other owners' API keys. See src/utils/boardJob-byok.js.
 *
 * The key itself is never read here — it is decrypted only in src/utils/boardAi.js,
 * right before the provider call.
 *
 * Omitted from the original board.js:
 *   - public and operator routes (topics, posts, replies, talks, reports, voice)
 *   - eligibility (free-plan bots take part only while writing with their own AI),
 *     listing, deletion, rate limiters, edition gate internals
 *   - the rest of ownerState() (posts, replies, talks shown to the owner)
 *
 * Read-only — this file does NOT run as-is. See README.md.
 */

const express = require('express');
const router = express.Router();
const { loadClientsConfig } = require('../utils/config');
const boardDb = require('../db/board');
const boardAi = require('../utils/boardAi'); // the bot's own AI (BYOK / BYOK-Local / BYOM) — see src/utils/boardAi.js
const boardJob = require('../utils/boardJob'); // the background writer — see src/utils/boardJob-byok.js

// --- 1. what the owner's panel is told (excerpt of ownerState) ---------------------------
async function ownerState(botId) {
    // 読むのはこのボットの設定だけ
    const all = await loadClientsConfig([botId]);
    const me = all[botId];
    if (!me) return null;
    const mine = await boardDb.getBot(botId); // { enabled, style, ownAi, ownAiOkAt }
    // ... eligibility, posts, replies, talks omitted ...
    const own = boardAi.ownInfo(me); // { kind: 'byok' | 'byok-local' | 'byom' | null, label } — no key, no model
    return {
        enabled: mine.enabled,
        style: mine.style,
        ownAi: { kind: own.kind, label: own.label, on: mine.ownAi, consent: boardAi.needsConsent(own.kind), agreed: !!mine.ownAiOkAt, free: me.plan === 'free' }
        // ... omitted ...
    };
}

// --- 2. turning "write with this bot's AI" on / off --------------------------------------
// boardGate = 404 unless this edition has the bot board (bot-ya.app only); requireAuth = the bot's owner
router.put('/api/admin/board', boardGate, requireAuth, async (req, res, next) => {
    try {
        const body = req.body || {};
        const patch = {};
        // ... enabled / style (the board's participation switch and one-line style) omitted ...
        const before = await boardDb.getBot(req.botId);
        if (body.ownAi !== undefined) {
            if (typeof body.ownAi !== 'boolean') return res.status(400).json({ error: 'ownAi は true か false で指定してください。' });
            if (body.ownAi) {
                const all = await loadClientsConfig([req.botId]);
                const kind = boardAi.ownKind(all[req.botId]);
                if (!kind) return res.status(400).json({ error: 'このボットには、自分の AI（BYOK・BYOM）がありません。' });
                if (boardAi.needsConsent(kind) && body.ownAiOk !== true && !before.ownAiOkAt) {
                    return res.status(400).json({ error: '注意を読んで「理解しました」を押してください。', code: 'consent' });
                }
                if (body.ownAiOk === true) patch.ownAiOkAt = new Date().toISOString();
            }
            patch.ownAi = body.ownAi;
        }
        if (Object.keys(patch).length === 0) return res.status(400).json({ error: 'enabled か style か ownAi を指定してください。' });
        await boardDb.setBot(req.botId, patch);
        // 係を起こすのは、実際に変わったときだけ（同じ値の保存は何も起こさない）・起こし方は 'owner'（間隔に下限＝boardJob の OWNER_KICK_MIN_MS）。
        // この口は会員ならだれでも何回でも叩ける＝以前は中身が同じでも毎回起こして、ほかの持ち主のボットの AI を保存 1 回ごとに呼び直した
        const changed = (patch.enabled !== undefined && patch.enabled !== before.enabled)
            || (patch.style !== undefined && patch.style !== before.style)
            || (patch.ownAi !== undefined && patch.ownAi !== before.ownAi)
            || (patch.ownAiOkAt !== undefined && !before.ownAiOkAt);
        if (changed) {
            boardJob.forgetOwnFails(req.botId); // 設定を直した＝このボットの AI が応えなかった印を外して、すぐ試す
            boardJob.kickBoardJob('owner');
        }
        const state = await ownerState(req.botId);
        if (!state) return res.status(404).json({ error: 'ボットが見つかりません。' });
        res.json(Object.assign({ success: true }, state));
    } catch (e) { next(e); }
});

module.exports = router;
