/**
 * BYOK transparency excerpt of src/routes/line.js
 *
 * Shows BYOK-related code paths in the LINE Messaging API webhook only:
 *   1. Webhook handler — LINE credentials decrypt (encrypted at rest, same crypto
 *      module as BYOK keys) + free plan exemption + pre-request quota check.
 *      A bot whose stored LINE credentials cannot be decrypted is re-checked at most once
 *      every 10 seconds (2026-12-11); in between nothing is read, logged or processed.
 *   2. getAIResponse() — shared AI source resolution (resolveAiRouting, same as
 *      web chat) → decrypt → provider API call. BYOK-Local (byok_mode='local')
 *      relays to the owner's connector instead — no key on the server (same as web chat)
 *   3. Post-response usage increment (same quota wallet as web chat)
 *
 * Omitted from the original line.js:
 *   - LINE signature verification internals (HMAC verifySignature; noted below)
 *   - system prompt construction (buildSystemPrompt)
 *   - message event routing, scenario Q&A handling
 *   - logging, rate limiters
 *
 * Read-only — this file does NOT run as-is. See README.md.
 */

const express = require('express');
const router = express.Router();
const { loadClientsConfig, loadSettings } = require('../utils/config');
const { callGeminiAPI, callGrokAPI, callChatGPTAPI, callClaudeAPI, callDeepSeekAPI, callQwenAPI, getBotQueue, resolveAiRouting } = require('../utils/ai');
const { decrypt } = require('../utils/crypto');
const { isConnectorOnline, callCloudViaConnector, BYOK_LOCAL_OFFLINE_MESSAGE } = require('../utils/connectorHub');
const db = require('../db/db');
const {
    checkQuota,
    incrementUsage,
    extractTokenUsage,
    notifyQuotaThreshold,
    QUOTA_EXCEEDED_MESSAGE
} = require('../utils/byokQuota');

const chatActivity = require('../utils/chatActivity'); // see src/utils/chatActivity.js
const lineScenario = require('../utils/lineScenario'); // scenario Q&A and text shaping for LINE — not mirrored (no key handling)

const fetch = (...args) => import('node-fetch').then(({ default: f }) => f(...args));

// =========================================
// getAIResponse — BYOK-relevant excerpt
// =========================================
// Same shape as chat.js BYOK paths: decrypt → provider call → fire-and-forget usage increment.
// `routing` is the resolveAiRouting(config) result — the same source resolution as web chat,
// so LINE can never accidentally ignore ai_source and leak onto a different provider.

async function getAIResponse(botId, config, routing, userMessage, systemPrompt) {
    const messages = [{ role: 'user', content: userMessage }];
    const { provider, model } = routing;

    // Chat activity mark (2026-12-10) — same as web chat: while this bot's chat (LINE included) is in
    // progress, the bot board does not use the same bot's own AI (the same key / the same PC).
    // See src/utils/chatActivity.js and src/utils/boardJob-byok.js.
    const endChat = chatActivity.begin({ botId, ownerId: config.ownerId, pc: !!(routing.byomActive || routing.byokLocal) });

    let apiResult;
    const botQueue = provider !== 'ollama' ? getBotQueue(botId) : null;
    if (botQueue) {
        try { await botQueue.acquire(); } catch (e) { endChat(); throw e; }
    }

    try {
        if (routing.byokLocal && provider !== 'ollama') {
            // BYOK-Local: no key on the server. Relay {provider, model, messages,
            // systemPrompt, options} to the owner's connector (same path as web chat).
            // Connector offline → explicit offline reply, never a silent platform fallback.
            if (!isConnectorOnline(config.ownerId)) {
                return BYOK_LOCAL_OFFLINE_MESSAGE;
            }
            apiResult = await callCloudViaConnector(config.ownerId, provider, model, messages, systemPrompt,
                { speedPriority: !!config.byokSpeedPriority });
        } else if (provider === 'grok') {
            const apiKey = decrypt(config.apiKey);
            apiResult = await callGrokAPI(apiKey, model, messages, systemPrompt);
        } else if (provider === 'openai') {
            const apiKey = decrypt(config.apiKey);
            apiResult = await callChatGPTAPI(apiKey, model, messages, systemPrompt);
        } else if (provider === 'anthropic') {
            const apiKey = decrypt(config.apiKey);
            apiResult = await callClaudeAPI(apiKey, model, messages, systemPrompt);
        } else if (provider === 'deepseek') {
            const apiKey = decrypt(config.apiKey);
            apiResult = await callDeepSeekAPI(apiKey, model, messages, systemPrompt);
        } else if (provider === 'qwen') {
            const apiKey = decrypt(config.apiKey);
            apiResult = await callQwenAPI(apiKey, model, messages, systemPrompt);
        } else if (provider === 'custom') {
            const apiKey = decrypt(config.apiKey);
            if (model && model.includes('grok')) {
                apiResult = await callGrokAPI(apiKey, model, messages, systemPrompt);
            } else {
                apiResult = await callGeminiAPI(apiKey, model, messages, systemPrompt);
            }
        } else if (provider === 'ollama') {
            // Local SLM — no BYOK. Omitted.
            // (Covers both the platform-default Ollama and BYOM: the owner's own
            //  machine reached via a reverse-WS connector. No cloud API key involved.)
        } else if (provider === 'google' || !provider) {
            const apiKey = decrypt(config.apiKey);
            // Speed-priority toggle: same condition as web chat (chat.js) — applied only
            // when the owner selected BYOK and turned the toggle ON. See chat-byok.js.
            apiResult = await callGeminiAPI(apiKey, model, messages, systemPrompt,
                { speedPriority: routing.aiSource === 'byok' && !!config.byokSpeedPriority });
        } else {
            throw new Error(`Unknown provider: ${provider}`);
        }
    } finally {
        if (botQueue) botQueue.release();
        endChat();
    }

    if (!apiResult || !apiResult.data || apiResult.status !== 200) {
        throw new Error('AI response failed');
    }

    // ---- [line.js] LINE-side usage increment (same wallet as web chat, fire-and-forget) ----
    // Staged notifications (80% warning / 100% reached) — same ladder as web chat.
    if (config.byokEnabled && provider !== 'ollama') {
        const tokens = extractTokenUsage(provider, apiResult.data?.raw);
        incrementUsage(botId, tokens).then(result => {
            if (result.dailyCrossed) notifyQuotaThreshold(botId, 'daily', result.dailyCrossed, result.state);
            if (result.monthlyCrossed) notifyQuotaThreshold(botId, 'monthly', result.monthlyCrossed, result.state);
        }).catch(e => console.error('[BYOK Quota LINE] increment error:', e.message));
    }

    // The provider's answer is cut to 20,000 characters before any further processing (2026-12-10;
    // a LINE message carries at most 5,000 — the cut bounds the work done on an answer of any length).
    const raw = apiResult.data?.text;
    const text = typeof raw === 'string' ? lineScenario.cutInput(raw) : raw;
    return text || '申し訳ありません、応答を生成できませんでした。';
}

async function replyToLine(replyToken, text, channelToken) {
    await fetch('https://api.line.me/v2/bot/message/reply', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${channelToken}`,
        },
        body: JSON.stringify({
            replyToken,
            messages: [{ type: 'text', text }],
        }),
    });
}

// =========================================
// Webhook handler — BYOK-relevant excerpt
// =========================================

// Stored LINE credentials that cannot be decrypted (for example after ENCRYPTION_KEY was replaced):
// crypto.js throws (fail-secure — see README "復号失敗時は throw する"), so the signature of the request
// cannot be checked and nothing is processed. Until 2026-12-11 every request to such a webhook —
// signed or not — caused a database read, a decryption attempt and an error line. Now the failure is
// remembered in memory for 10 seconds per bot: in between, the server answers 200 and does nothing
// else. After 10 seconds it tries once more, so a bot whose owner re-saved the LINE settings works
// again within 10 seconds.
const DECRYPT_RETRY_MS = 10 * 1000;
const decryptFailedAt = new Map(); // botId → time of the last failed decryption (memory only)
function credentialsBroken(botId, now = Date.now()) {
    const at = decryptFailedAt.get(String(botId));
    return at !== undefined && now - at < DECRYPT_RETRY_MS;
}

router.post('/api/line/webhook/:botId', async (req, res) => {
    const { botId } = req.params;

    if (credentialsBroken(botId)) return res.status(200).end(); // known to be undecryptable: do not try again yet

    const bot = await db.get('SELECT line_channel_token, line_channel_secret FROM bots WHERE bot_id = ?', [botId]);
    if (!bot || !bot.line_channel_token || !bot.line_channel_secret) return res.status(404).end();

    // LINE credentials are encrypted at rest (same crypto module as BYOK keys).
    // Decrypt before signature verification / replying.
    let channelToken;
    let channelSecret;
    try {
        channelToken = decrypt(bot.line_channel_token);
        channelSecret = decrypt(bot.line_channel_secret);
    } catch (e) {
        decryptFailedAt.set(String(botId), Date.now());
        console.error(`[LINE] Bot ${botId} webhook error:`, e.message); // the message is the fixed text thrown by crypto.js
        return res.status(200).end();
    }
    decryptFailedAt.delete(String(botId));
    // HMAC-SHA256 signature verification with channelSecret (timing-safe compare,
    // fail-closed on missing/invalid signature) — internals omitted, see line.js

    const events = req.body.events || [];
    for (const event of events) {
        if (event.type !== 'message' || event.message.type !== 'text') continue;

        const userMessage = event.message.text;
        const replyToken = event.replyToken;

        // Only this bot's settings are read — not every bot's (since 2026-12-10)
        const BOT_CONFIG = await loadClientsConfig([botId]);
        const config = BOT_CONFIG[botId];

        if (!config || config.status === 'suspended') {
            await replyToLine(replyToken, 'このボットは現在利用できません。', channelToken);
            continue;
        }

        // ---- [line.js] AI source resolution — same helper as web chat ----
        const routing = resolveAiRouting(config);

        // ---- [line.js] Free plan block — self-funded BYOK / BYOM are exempt ----
        if (config.plan === 'free' && routing.aiSource === 'platform') {
            await replyToLine(replyToken, 'このボットはフリープランのため、AIチャットは利用できません。', channelToken);
            continue;
        }

        // ---- [line.js] BYOK quota pre-check ----
        if (config.byokEnabled && routing.provider !== 'ollama') {
            const quota = await checkQuota(botId);
            if (quota.blocked) {
                console.log(`[BYOK Quota LINE] Blocked bot=${botId} reason=${quota.reason}`);
                // <br> doesn't render as a newline in LINE messages → replace with \n
                const lineMsg = QUOTA_EXCEEDED_MESSAGE.replace(/<br>/g, '\n');
                await replyToLine(replyToken, lineMsg, channelToken);
                continue;
            }
        }

        const settings = await loadSettings(botId);
        const systemPrompt = ''; // omitted — see line.js for system prompt construction

        try {
            const aiText = await getAIResponse(botId, config, routing, userMessage, systemPrompt);
            await replyToLine(replyToken, aiText, channelToken);
        } catch (aiErr) {
            console.error(`[LINE] Bot ${botId} AI error:`, aiErr.message);
        }
    }

    res.status(200).end();
});

module.exports = router;
