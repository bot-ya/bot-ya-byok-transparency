/**
 * BYOK transparency excerpt of src/routes/chat.js
 *
 * Shows the BYOK-related code paths only:
 *   1. AI source resolution (resolveAiRouting) — the bot owner explicitly selects
 *      'platform' / 'byok' / 'byom'; BYOK is used only when selected (no implicit override)
 *   2. Free plan exemption for self-funded sources (BYOK / BYOM)
 *   3. Pre-request quota check (block if over limit)
 *   4a. BYOK-Local (byok_mode='local'): the server holds NO key. The request is relayed
 *       to the owner's machine over the reverse-WS connector as a fixed semantic schema
 *       {provider, model, messages, systemPrompt, options} — no URL, no headers, no key.
 *       The connector (see connector/bot-ya-connector.js) builds the HTTP request from
 *       its own hardcoded provider table and its locally-stored key.
 *   4b. BYOK (server custody): Decrypt → provider API call
 *       (Grok / OpenAI / Anthropic / DeepSeek / Qwen / custom / Gemini)
 *   5. Post-response usage increment (fire-and-forget) + over-limit email notification.
 *      For BYOK-Local the connector reports usage in the relay's end frame, so quota
 *      tracking works identically without the key ever touching the server.
 *      A streaming reply that is cut midway (the visitor's page went away, or a consulting bot
 *      stopped waiting) is counted too, by an estimate (2026-12-11) — see the note at the end.
 *   6. "Consult" (bot-to-bot, 2026-11-26): a bot may register ONE partner bot. For a streaming
 *      reply the owner's provider can be called twice for one question (pass 1 decides whether
 *      to consult, pass 2 words the partner's answer) — both passes use the same key path shown
 *      here and both are counted (when the stopped pass 1 reports no usage, an estimate is added —
 *      2026-12-10). No key is ever passed between bots. See the note at the end.
 *   7. Chat activity mark (2026-12-10): while a chat is in progress the bot board does not use the
 *      same bot's own AI (the same key / the same PC) — see src/utils/chatActivity.js.
 *   8. What a visitor sees when a BYOK-Local relay fails (2026-12-17): only a fixed guidance message.
 *      The connector's error text is written on the owner's machine, so it is no longer passed on
 *      as it is — see visitorSafeError in src/utils/connectorHub-cloud.js and the note at the end.
 *
 * Omitted from the original chat.js:
 *   - origin allowlist / domain check
 *   - RAG vector search (vectordb / embeddings)
 *   - knowledge base assembly / system prompt construction
 *   - Ollama branch (local SLM / BYOM reverse-WS connector relay, no BYOK)
 *   - rate limiters, logging, error handling
 *
 * Read-only — this file does NOT run as-is. See README.md.
 */

const express = require('express');
const router = express.Router();
const { loadClientsConfig } = require('../utils/config');
const { callGeminiAPI, callGrokAPI, callChatGPTAPI, callClaudeAPI, callDeepSeekAPI, callQwenAPI, getBotQueue, resolveAiRouting } = require('../utils/ai');
const { decrypt } = require('../utils/crypto');
const { isConnectorOnline, callCloudViaConnector, BYOK_LOCAL_OFFLINE_MESSAGE, visitorSafeError } = require('../utils/connectorHub');
const {
    checkQuota,
    incrementUsage,
    extractTokenUsage,
    notifyQuotaThreshold,
    QUOTA_EXCEEDED_MESSAGE
} = require('../utils/byokQuota');
const { AppError } = require('../middleware/errorHandler');
const consult = require('../utils/consult'); // "consult" (bot-to-bot) — no key handling; see the note at the end
const chatActivity = require('../utils/chatActivity'); // see src/utils/chatActivity.js

// ---- [chat.js] Provider error scrub (2026-08-18) ----
// Non-200 provider payloads are forwarded to the client (they carry the owner's
// debugging info: wrong model name, quota exhausted, etc.). Forwarding used to
// rely on the upstream assumption that providers never echo API key values in
// error payloads; that assumption is no longer load-bearing. Key-shaped strings
// are scrubbed to [REDACTED] before both the client forward and the server log.
// Payloads that cannot be JSON-serialized fall back fail-secure to a fixed message.
const PROVIDER_KEY_PATTERNS = [
    /sk-[A-Za-z0-9_-]{16,}/g,        // OpenAI (sk- / sk-proj-)・Anthropic (sk-ant-)・DeepSeek・Qwen (DashScope)
    /AIza[0-9A-Za-z_-]{20,}/g,       // Google API key
    /xai-[A-Za-z0-9_-]{16,}/g,       // xAI
    /Bearer\s+[A-Za-z0-9._~+/=-]{16,}/g // reflected Authorization headers
];
function scrubProviderError(payload) {
    try {
        let s = JSON.stringify(payload);
        if (typeof s !== 'string') return { error: 'Upstream provider error' };
        for (const re of PROVIDER_KEY_PATTERNS) s = s.replace(re, '[REDACTED]');
        return JSON.parse(s);
    } catch (e) {
        return { error: 'Upstream provider error' };
    }
}

// =========================================
// /api/chat handler — BYOK-relevant excerpt
// =========================================

router.post('/api/chat', async (req, res, next) => {
    try {
        // ---- [chat.js] Input check + history cap (normalizeChatMessages, omitted helper) ----
        // role must be 'user' / 'assistant' and content a string (anything else → 400). Only the last
        // 40 messages and at most 20,000 chars of history before the current question are kept
        // (oldest dropped) — this bounds what is sent to the provider with the owner's key.
        const incoming = normalizeChatMessages(req.body.messages);
        if (incoming.error) return next(new AppError(incoming.error, 400));
        const messages = incoming.messages;
        const botId = typeof req.body.botId === 'string' && req.body.botId ? req.body.botId : 'default';
        const client = watchClientGone(res); // { gone, signal } — the visitor's page went away (omitted helper)

        // consultFrom = the asking bot's id when this request is a "consult" coming from another bot
        // inside this server (marked with a per-process random token), otherwise null (omitted helper).
        const consultFrom = consult.internalFrom(req);
        // Only the settings of the bots involved are read — this bot and, for a consult request,
        // the asking bot — not every bot's (since 2026-12-10).
        const BOT_CONFIG = await loadClientsConfig(consultFrom ? [botId, consultFrom] : [botId]);
        // BOT_CONFIG is an object without a prototype (since 2026-12-11): a botId such as "__proto__"
        // or "constructor" is simply "not found" (before, it picked up an inherited property and the
        // request ended in a 500 instead of this 404 — no provider was called either way).
        const config = BOT_CONFIG[botId];
        if (!config) return next(new AppError("Bot ID not found.", 404));

        // ---- [chat.js] AI source resolution — shared with the LINE webhook ----
        // The owner explicitly selects the inference source ('platform' / 'byok' / 'byom').
        // BYOK credentials are used only when aiSource === 'byok' resolves the provider here.
        const { aiSource, provider, model, byomActive, byokLocal } = resolveAiRouting(config);
        const SYSTEM_PROMPT = ''; // omitted — see chat.js for system prompt construction

        // ---- [chat.js] Free plan block — self-funded BYOK / BYOM are exempt ----
        if (config.plan === 'free' && aiSource === 'platform') {
            return next(new AppError("フリープランではAIチャットは利用できません。シナリオQ&Aをご利用ください。", 403));
        }

        // ---- [chat.js] BYOK quota pre-check ----
        // Cloud API providers (=BYOK active) only. Ollama is excluded (self-hosted, free).
        const byokQuotaApplies = config.byokEnabled && provider !== 'ollama';
        if (byokQuotaApplies) {
            const quota = await checkQuota(botId);
            if (quota.blocked) {
                console.log(`[BYOK Quota] Blocked bot=${botId} reason=${quota.reason}`);
                return next(new AppError(QUOTA_EXCEEDED_MESSAGE, 429));
            }
        }

        // ---- [chat.js] Chat activity mark (2026-12-10) ----
        // From here the provider is called: remember that this bot's chat (and, for BYOK-Local / BYOM,
        // the owner's PC) is in progress until the response ends or the visitor's page goes away.
        // The bot board writes with this bot's own AI only while this has been quiet (see
        // src/utils/chatActivity.js and src/utils/boardJob-byok.js) — chat and the board do not use
        // the same key / the same PC at the same moment.
        const endChat = chatActivity.begin({ botId, ownerId: config.ownerId, pc: byomActive || byokLocal });
        if (client.gone || res.destroyed) endChat(); else res.once('close', endChat);

        let apiResult;
        const botQueue = provider !== 'ollama' ? getBotQueue(botId) : null;
        if (botQueue) {
            // A full queue throws QueueFullError (503 with a plain "busy" message). If the visitor's page
            // goes away while waiting, the seat is returned at once and nothing is sent to the provider.
            try {
                await botQueue.acquire(client.signal);
            } catch (e) {
                if (client.gone) return;
                throw e;
            }
        }

        try {
            // ---- [chat.js] BYOK-Local: no key on the server — relay to the owner's machine ----
            // The payload sent over the WS is ONLY {provider, model, messages, systemPrompt,
            // options}. The server cannot specify a URL, path or headers, so even a fully
            // compromised server cannot make the connector send the key anywhere but the
            // provider hardcoded in the connector's own allowlist.
            if (byokLocal) {
                if (!isConnectorOnline(config.ownerId)) {
                    // Owner's connector app is offline → explicit offline message.
                    // Never silently falls back to the platform model.
                    return res.json({ text: BYOK_LOCAL_OFFLINE_MESSAGE });
                }
                apiResult = await callCloudViaConnector(config.ownerId, provider, model, messages, SYSTEM_PROMPT,
                    { speedPriority: !!config.byokSpeedPriority });

            // ---- [chat.js] BYOK (server custody): decrypt → provider call ----
            } else if (provider === 'grok') {
                const apiKey = decrypt(config.apiKey);
                if (!apiKey) {
                    return next(new AppError("Server Error: Grok API Key not configured.", 500));
                }
                apiResult = await callGrokAPI(apiKey, model, messages, SYSTEM_PROMPT);

            } else if (provider === 'openai') {
                const encryptedKey = config.apiKey;
                const apiKey = decrypt(encryptedKey);
                if (!apiKey) {
                    return next(new AppError("Configuration Error: OpenAI API Key is missing.", 500));
                }
                apiResult = await callChatGPTAPI(apiKey, model, messages, SYSTEM_PROMPT);

            } else if (provider === 'anthropic') {
                const encryptedKey = config.apiKey;
                const apiKey = decrypt(encryptedKey);
                if (!apiKey) {
                    return next(new AppError("Configuration Error: Anthropic API Key is missing.", 500));
                }
                apiResult = await callClaudeAPI(apiKey, model, messages, SYSTEM_PROMPT);

            } else if (provider === 'deepseek') {
                const apiKey = decrypt(config.apiKey);
                if (!apiKey) {
                    return next(new AppError("Configuration Error: DeepSeek API Key is missing.", 500));
                }
                apiResult = await callDeepSeekAPI(apiKey, model, messages, SYSTEM_PROMPT);

            } else if (provider === 'qwen') {
                const apiKey = decrypt(config.apiKey);
                if (!apiKey) {
                    return next(new AppError("Configuration Error: Qwen API Key is missing.", 500));
                }
                apiResult = await callQwenAPI(apiKey, model, messages, SYSTEM_PROMPT);

            } else if (provider === 'custom') {
                // [SECURITY] Strict BYOK Enforcement
                const encryptedKey = config.apiKey;
                const apiKey = decrypt(encryptedKey);
                if (!apiKey) {
                    return next(new AppError("Configuration Error: Custom API Key is missing.", 400));
                }
                // Dynamic Provider Inference for BYOK
                if (model && model.includes('grok')) {
                    apiResult = await callGrokAPI(apiKey, model, messages, SYSTEM_PROMPT);
                } else {
                    apiResult = await callGeminiAPI(apiKey, model, messages, SYSTEM_PROMPT);
                }

            } else if (provider === 'ollama') {
                // Local SLM branch — no BYOK, no quota. Omitted.
                // (Covers both the platform-default Ollama and BYOM: the owner's own
                //  machine reached via a reverse-WS connector. No cloud API key involved.)

            } else if (provider === 'google' || !provider) {
                const apiKey = decrypt(config.apiKey);
                if (!apiKey) {
                    return next(new AppError("Server Error: Gemini API Key not configured.", 500));
                }
                // Speed-priority toggle (owner opt-in, /api/admin/byok/speed-priority):
                // only when ON does the Gemini request carry a thinkingConfig that
                // minimizes the default "thinking" phase — generation-aware:
                // Gemini 2.x = thinkingBudget:0, Gemini 3+ = thinkingLevel
                // ('minimal' for Flash, 'low' for Pro; 3.x rejects thinkingBudget
                // with 400 invalid argument). OFF sends no generationConfig at all,
                // so non-thinking models are unaffected.
                // Applied only when the owner selected BYOK as the AI source.
                apiResult = await callGeminiAPI(apiKey, model, messages, SYSTEM_PROMPT,
                    { speedPriority: aiSource === 'byok' && !!config.byokSpeedPriority });
            } else {
                return next(new AppError(`Unknown provider: ${provider}`, 500));
            }
        } finally {
            if (botQueue) botQueue.release();
        }

        if (!apiResult || !apiResult.data) {
            return next(new AppError("Provider returned empty response", 502));
        }

        if (apiResult.status !== 200) {
            // A failure that came through the connector (BYOK-Local; connectorHub marks it with
            // connector: true): the text was written on the owner's machine. The visitor gets a fixed
            // guidance message only, and always a 502 (2026-12-17). The raw text goes to the server log.
            if (apiResult.connector) {
                console.error("Connector Error:", JSON.stringify(scrubProviderError(apiResult.data)));
                return res.status(502).json({ error: { message: visitorSafeError(apiResult.data?.error?.message) } });
            }
            // Upstream error payload is forwarded AFTER key-shape scrubbing (see
            // scrubProviderError above) — no longer trusting providers to keep key
            // values out of error payloads. See README.md "Security design choices".
            const scrubbed = scrubProviderError(apiResult.data?.raw || apiResult.data);
            console.error("Upstream API Error:", JSON.stringify(scrubbed, null, 2));
            return res.status(apiResult.status).json(scrubbed);
        }

        // ---- [chat.js] Post-response usage increment (fire-and-forget) ----
        // Staged owner email notifications: 80% warning (chat keeps running) and
        // 100% limit-reached. Each stage fires exactly once per period (0→80→100
        // ladder in byokQuota.js); a single jump past 100% skips the 80% warning.
        if (byokQuotaApplies) {
            const tokens = extractTokenUsage(provider, apiResult.data?.raw);
            incrementUsage(botId, tokens).then(result => {
                if (result.dailyCrossed) notifyQuotaThreshold(botId, 'daily', result.dailyCrossed, result.state);
                if (result.monthlyCrossed) notifyQuotaThreshold(botId, 'monthly', result.monthlyCrossed, result.state);
            }).catch(e => console.error('[BYOK Quota] increment error:', e.message));
        }

        res.json({ text: apiResult.data?.text || '' });
    } catch (e) {
        next(e);
    }
});

/*
 * ---- [chat.js] Streaming replies + "consult" (bot-to-bot, 2026-11-26) ----
 *
 * The handler above shows the non-streaming call. Streaming replies use the stream variants of
 * the same adapters with the same key handling (decrypt → provider, or the BYOK-Local relay).
 *
 * A bot owner may register ONE partner bot and a one-line description of what the partner knows.
 * The partner is either another bot of the SAME owner, or (since 2026-11-27) another owner's bot
 * that is publicly listed in the directory AND whose owner switched on "accept consults from
 * other bots" (off by default; switching it off stops consults at once). For a streaming reply:
 *
 *   pass 1  The owner's provider is called as usual; a short layer appended to the system prompt
 *           asks the model to state on its first line whether this question should go to the partner.
 *           If not, pass 1 simply is the reply (no extra call).
 *   consult If yes, pass 1 is stopped and the visitor's CURRENT question (one message, no history)
 *           is sent to the partner bot's /api/chat inside this server (127.0.0.1, marked with a
 *           per-process random token; the partner re-checks that the asking bot registered it).
 *           The partner answers with ITS OWN AI source. If the partner is a BYOK bot, the partner's
 *           key is used and counted against the partner's quota, exactly as for a visitor's question.
 *           No key and no credential is passed from one bot to the other. The partner never consults
 *           a third bot (depth 1).
 *   pass 2  The owner's provider is called once more, with the partner's answer appended to the
 *           system prompt, and that reply is streamed to the visitor.
 *
 * So the owner's key is used for at most two provider calls per question. Both are counted:
 */
//                    streamResult.stream = viaConsult(streamResult.stream, async (sp) => {
//                        // 相談先を待つあいだ返していた席を取り直す（列の先頭）。取れない＝待っているあいだに画面が消えた＝何も流さない
//                        if (seat && !(await seat.take())) return null;
//                        const again = await adapter.stream(apiKey, model, outboundMessages, sp); // pass 2 (sp = base prompt + partner's answer)
//                        if (again.status !== 200) throw new Error(`consult second pass upstream status ${again.status}`);
//                        consultMetas.push(again.meta);
//                        return again.stream;
//                    }, seat);
//                    ...
//                    if (byokQuotaApplies) {
//                        const firstTokens = extractTokenUsage(provider, streamResult.meta?.raw);
//                        let tokens = firstTokens + consultMetas.reduce((sum, m) => sum + extractTokenUsage(provider, m && m.raw), 0);
//                        if (consulted && firstTokens === 0) {
//                            tokens += extractPromptTokens(provider, consultMetas[0] && consultMetas[0].raw)
//                                || estimatePromptTokens(SYSTEM_PROMPT, outboundMessages);
//                        }
//                        incrementUsage(botId, tokens).then(result => {
//                            if (result.dailyCrossed) notifyQuotaThreshold(botId, 'daily', result.dailyCrossed, result.state);
//                            if (result.monthlyCrossed) notifyQuotaThreshold(botId, 'monthly', result.monthlyCrossed, result.state);
//                        }).catch(e => console.error('[BYOK Quota] increment error:', e.message));
//                    }
/*
 * Pass 1 of a consult is stopped as soon as its first line is read. Some providers then report no
 * usage (the OpenAI-compatible ones send usage only in the last chunk; the BYOK-Local connector
 * reports after completion) although the provider did process — and bill — the whole input of
 * pass 1. Since 2026-12-10 the server therefore adds an estimate when pass 1 reported nothing:
 * the input size of pass 2 (same base prompt, only the consult layer differs), or, when pass 2
 * does not run, an estimate from the character count (extractPromptTokens / estimatePromptTokens
 * in src/utils/byokQuota.js). The estimate errs on the high side on purpose — the limit is the
 * owner's safety valve. Before that change about half of the input of a consulted question was
 * missing from the counted usage.
 *
 * The bot's seat (getBotQueue — at most 3 concurrent provider calls per bot) is returned while the
 * asking bot waits for the partner's answer and taken again, at the front of the queue, before
 * pass 2 (since 2026-12-10). Holding it while waiting made two cloud bots that consult each other
 * block one another until the consult timed out.
 *
 * The pre-request quota check (checkQuota above) runs once per visitor question, before pass 1.
 * The consult layer and the internal request are in src/utils/consult.js and src/utils/prompt.js
 * (not mirrored: they contain no key handling). Bots without a registered partner are unaffected.
 *
 * What the partner's answer can do (since 2026-12-10): the answer is put into the prompt of pass 2
 * flattened to one line, followed by a line that tells the model it is text written by the partner
 * and not an instruction (measured with the server's standard local model: injected instructions
 * were followed 22 times out of 24 before, 2 out of 48 after). This is a mitigation, not a
 * guarantee. Consult requests to a partner are counted in their own per-bot bucket (15 a minute,
 * all asking bots together), separate from the 30 a minute of the partner's direct visitors — for a
 * BYOK partner this bounds how often other bots' visitors can cause the partner's key to be used.
 *
 * Showing the exchange ("relay", 2026-11-28, bot-ya.app only, off by default per bot): when the
 * asking bot's owner switches on "show the consultation", the same reply stream also carries
 * `relay` events — the partner's name and icon when the consult starts (and the partner's bot id
 * only if that bot is publicly listed), then the partner's answer text (the text pass 2 receives,
 * before it is flattened to one line) — and the chat page shows them as a small exchange above the
 * reply. These events are display only: they add no provider call and no extra usage, and they
 * carry no key or credential.
 * When the partner belongs to ANOTHER owner (since 2026-12-10): image and video embeds are removed
 * from the partner's answer before it is shown or handed to pass 2 (a Markdown image keeps only its
 * alt text, links to image / video files are dropped, ordinary links stay); the asking bot's reply
 * is rendered without images, videos or link-preview cards; and the partner's icon is sent only if
 * it is an image stored on this server. So the visitor's browser is not made to contact a server
 * chosen by the partner's owner. Links in the reply stay clickable.
 *
 * On the avatar page (same switch, since 2026-11-28) the first `relay` event additionally carries
 * what the page needs to show the partner in a small window and let it say the first sentence of
 * its answer in its own voice: the partner's 3D model URL and display tuning (only when both bots
 * belong to the SAME owner), the partner's text-to-speech voice id and speed, and whether the
 * partner has a public avatar page (the target of the "talk" link). That sentence is synthesized
 * by the server's own text-to-speech engine through the existing public endpoint. Again display
 * only: no provider call, no extra usage, no key or credential.
 *
 * A spoken line before the consult (avatar page, since 2026-11-29, with or without the switch):
 * the `status` event that announces the consult also carries one short sentence for the asking
 * bot to say aloud ("I'll ask <partner>."). The sentence is picked from a fixed list on the
 * server; no AI writes it. No provider call, no usage.
 *
 * The partner says the whole answer (avatar page, same switch, since 2026-11-29): when the avatar
 * page asks for it (`partnerSpeaks: true` in the request) and the partner's answer arrived, pass 2
 * is NOT run. The `relay` answer event carries `full: true`, the page reads the partner's whole
 * answer in the partner's voice, and the asking bot's own reply is one closing sentence from a
 * fixed list on the server. So for such a question the owner's key is used for ONE provider call
 * (pass 1, stopped right after its first line) instead of two. Its usage is counted when the
 * provider reports it; when a stream stopped early reports none, the estimate described above is
 * added instead. The partner side is unchanged (its own AI source, its own quota). If the partner's
 * answer did not arrive, pass 2 runs as before. The conversation log of the asking bot keeps the
 * partner's answer followed by the closing sentence.
 */

/*
 * ---- [chat.js] A streaming reply that is cut midway is counted too (since 2026-12-11) ----
 *
 * When the visitor's page goes away in the middle of a streaming reply — or, for a consult, when the
 * asking bot stops waiting for its partner (its visitor left, the consult timed out, the answer grew
 * too long) — the server stops reading the provider's stream. Providers usually report usage at the
 * end of a stream, so for such a reply no usage arrives. Until 2026-12-11 nothing was counted then,
 * although the provider did process (and bill) the whole input and the output produced so far.
 *
 * Now the server adds, once per question, for every provider call that was started: the reported
 * usage when it did arrive, otherwise the input size estimated from the character count
 * (estimatePromptTokens in src/utils/byokQuota.js — one token per character, on the high side on
 * purpose: the limit is the owner's safety valve), plus the number of characters already sent.
 */
//        let cutCounted = false;
//        const countCutStream = (sentChars, firstMeta) => {
//            if (!byokQuotaApplies || cutCounted) return;
//            cutCounted = true;
//            const promptEstimate = estimatePromptTokens(SYSTEM_PROMPT, outboundMessages);
//            let tokens = 0;
//            let missing = false;
//            for (const meta of [firstMeta].concat(consultMetas)) { // pass 1, and pass 2 if it was started
//                const real = extractTokenUsage(provider, meta && meta.raw);
//                if (real > 0) tokens += real;
//                else { tokens += promptEstimate; missing = true; }
//            }
//            if (missing) tokens += Math.max(0, sentChars || 0);
//            incrementUsage(botId, tokens).then(result => {
//                if (result.dailyCrossed) notifyQuotaThreshold(botId, 'daily', result.dailyCrossed, result.state);
//                if (result.monthlyCrossed) notifyQuotaThreshold(botId, 'monthly', result.monthlyCrossed, result.state);
//            }).catch(e => console.error('[BYOK Quota] increment error:', e.message));
//        };
//        ...
//                    let fullText = "";
//                    try {
//                        for await (const chunk of streamResult.stream) {
//                            if (client.gone) break; // the visitor's page went away: stop writing, stop the provider's stream
//                            res.write(`data: ${JSON.stringify({ chunk })}\n\n`);
//                            fullText += chunk;
//                        }
//                        if (client.gone) countCutStream(fullText.length, streamResult.meta);
//                        if (client.gone) return;
//                        ...
//                    } catch (e) {
//                        if (client.gone) countCutStream(fullText.length, streamResult.meta); // e.g. left while waiting for the partner
//                        if (client.gone) return;
//                        ...
//                    }
/*
 * ---- [chat.js] What a visitor sees when a streaming BYOK-Local relay fails (2026-12-17) ----
 *
 * Until 2026-12-17 the connector's error text was written to the visitor's stream as it was. That
 * text is produced on the owner's machine: the official connector puts the provider's raw error in
 * it (which can name the owner's organisation or show the last characters of a key), and a
 * hand-written client could send any text at all. Now it goes through visitorSafeError first:
 */
//                        console.error("Cloud Stream Error:", e);          // the raw text stays in the server log
//                        const clientMsg = byokLocal
//                            ? visitorSafeError(e && e.message)            // BYOK-Local: fixed guidance messages only
//                            : "AIプロバイダーとの通信中にエラーが発生しました。しばらくしてから再度お試しください。"; // server custody: always this sentence
//                        res.write(`data: ${JSON.stringify({ error: clientMsg })}\n\n`);
/*
 * A consult request to a partner bot is an ordinary /api/chat request inside this server. So when
 * the asking side cuts it, a BYOK partner's usage is counted in the same way (before, a partner's
 * key could be used for a cut answer without anything being counted against the partner's limit).
 * The local model (Ollama) and BYOM have no usage to count and are unchanged.
 */

module.exports = router;
