import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EVENTS_FILE = path.resolve(__dirname, '..', 'events.json');
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const VALID_CATEGORIES = new Set(['merch', 'event', 'release', 'media']);

const DEFAULT_SOURCES = [
    'https://idolmaster-official.jp/news?brand=sidem',
    'https://idolmaster-official.jp/live_event?brand=sidem',
    'https://www.lantis.jp/sidem/'
];

const isDryRun = process.argv.includes('--dry-run');
const usePlaywright = process.env.USE_PLAYWRIGHT === 'true';
const geminiApiKey = (process.env.GEMINI_API_KEY || '').trim().replace(/^['"]|['"]$/g, '');
const geminiModel = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
const DEFAULT_FALLBACK_MODELS = ['gemini-3.5-flash', 'gemini-3-flash'];
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function getCandidateModels() {
    const envFallbacks = (process.env.GEMINI_FALLBACK_MODELS || '')
        .split(',')
        .map((m) => m.trim())
        .filter(Boolean);
    const list = [geminiModel, ...(envFallbacks.length > 0 ? envFallbacks : DEFAULT_FALLBACK_MODELS)];
    return [...new Set(list)];
}

function getJstTodayStr(nowMs = Date.now()) {
    const jstNow = new Date(nowMs + JST_OFFSET_MS);
    const y = jstNow.getUTCFullYear();
    const m = String(jstNow.getUTCMonth() + 1).padStart(2, '0');
    const d = String(jstNow.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function getSources() {
    const envSources = process.env.SCHEDULE_SOURCES;
    if (!envSources) return DEFAULT_SOURCES;
    return envSources
        .split(',')
        .map((s) => s.trim())
        .filter((s) => /^https?:\/\//i.test(s));
}

function htmlToReadableTextAndLinks(html, baseUrl) {
    const links = [];
    const seenHref = new Set();
    const anchorRegex = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = anchorRegex.exec(html)) !== null) {
        const rawHref = match[1].trim();
        if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) continue;
        try {
            const absUrl = new URL(rawHref, baseUrl).href;
            const label = match[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
            if (label && !seenHref.has(absUrl)) {
                seenHref.add(absUrl);
                links.push(`${label} -> ${absUrl}`);
            }
        } catch {
            // Skip malformed URLs
        }
    }

    const text = html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
        .replace(/<[^>]+>/g, '\n')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/\n{2,}/g, '\n')
        .trim();

    return {
        text: text.slice(0, 20000),
        links: links.slice(0, 120).join('\n'),
        linksCount: Math.min(links.length, 120)
    };
}

async function fetchSourcePlain(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
        const res = await fetch(url, {
            signal: controller.signal,
            headers: {
                'User-Agent': '315-Production-Schedule-Bot/1.0 (+https://github.com/)'
            }
        });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status} ${res.statusText}`);
        }
        const html = await res.text();
        return htmlToReadableTextAndLinks(html, url);
    } finally {
        clearTimeout(timer);
    }
}

async function fetchSources(urls) {
    if (usePlaywright) {
        try {
            const { chromium } = await import('playwright');
            const browser = await chromium.launch({ headless: true });
            const results = [];
            try {
                const page = await browser.newPage({
                    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
                });
                for (const url of urls) {
                    try {
                        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
                        await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
                        await page.waitForTimeout(2000);
                        const html = await page.content();
                        const parsed = htmlToReadableTextAndLinks(html, url);
                        results.push({ url, ok: true, ...parsed });
                    } catch (err) {
                        console.warn(`[Playwright] Failed to fetch ${url}:`, err.message);
                        results.push({ url, ok: false, error: err.message });
                    }
                }
            } finally {
                await browser.close();
            }
            return results;
        } catch (err) {
            console.warn('[Playwright] Falling back to plain HTTP fetch:', err.message);
        }
    }

    const results = [];
    for (const url of urls) {
        try {
            const parsed = await fetchSourcePlain(url);
            results.push({ url, ok: true, ...parsed });
        } catch (err) {
            console.warn(`[HTTP] Failed to fetch ${url}:`, err.message);
            results.push({ url, ok: false, error: err.message });
        }
    }
    return results;
}

function sanitizeUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    const trimmed = rawUrl.trim();
    if (!/^https?:\/\//i.test(trimmed)) return '';
    try {
        return new URL(trimmed).href;
    } catch {
        return '';
    }
}

function isValidDateStr(str) {
    return typeof str === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(str);
}

function normalizeTitle(str) {
    return String(str || '').replace(/\s+/g, '').toLowerCase();
}

function makeSlugId(title, startDate) {
    const cleanDate = startDate.replace(/-/g, '');
    const hash = Array.from(title).reduce((acc, ch) => ((acc * 31 + ch.charCodeAt(0)) >>> 0), 0);
    return `auto_${cleanDate}_${hash.toString(36)}`;
}

async function extractNewEventsWithGemini(fetchedPages, existingEvents, todayStr) {
    const activePages = fetchedPages.filter((p) => p.ok && (p.text || p.links));
    if (activePages.length === 0) {
        console.log('No readable source content fetched.');
        return [];
    }

    const existingSummary = existingEvents.map((e) => ({
        title: e.title,
        startDate: e.startDate,
        endDate: e.endDate,
        url: e.url
    }));

    const sourceDump = activePages
        .map((p) => `### SOURCE: ${p.url}\n[TEXT]\n${p.text}\n[LINKS]\n${p.links}`)
        .join('\n\n---\n\n')
        .slice(0, 45000);

    const prompt = [
        `本日は ${todayStr} (JST) です。`,
        `以下のアイドルマスター SideM 公式情報ソースから、既存スケジュール一覧にまだ登録されていない「新しい予定・チケット申込期限・入金期限・物販受注期間・CD/BD発売日・配信予定」を抽出してください。`,
        `ルール:`,
        `1. 既に登録済みの予定と同一または実質重複するものは絶対に出力しないでください。`,
        `2. 日付(YYYY-MM-DD)が本文やリンクから明確に確認できないものは推測せず除外してください。`,
        `3. category は "merch" | "event" | "release" | "media" のいずれかにしてください。`,
        `4. 出力は必ず JSON オブジェクト {"newEvents": [...]} 形式のみにしてください。新着がなければ {"newEvents": []} にしてください。`,
        `各要素の形式: { "title": string, "category": "merch"|"event"|"release"|"media", "startDate": "YYYY-MM-DD", "endDate": "YYYY-MM-DD", "url": "https://...", "description": string }`,
        ``,
        `## 既存スケジュール一覧`,
        JSON.stringify(existingSummary),
        ``,
        `## 取得した公式情報`,
        sourceDump
    ].join('\n');

    const requestBody = JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
            responseMimeType: 'application/json',
            temperature: 0.1
        }
    });

    const candidateModels = getCandidateModels();
    let lastError = null;

    for (const model of candidateModels) {
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
        const maxAttempts = 3;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 45000);
            try {
                const res = await fetch(endpoint, {
                    method: 'POST',
                    signal: controller.signal,
                    headers: {
                        'Content-Type': 'application/json',
                        'x-goog-api-key': geminiApiKey
                    },
                    body: requestBody
                });

                if (res.ok) {
                    const payload = await res.json();
                    const rawText = payload?.candidates?.[0]?.content?.parts?.[0]?.text;
                    if (!rawText) return [];
                    const parsed = JSON.parse(rawText);
                    return Array.isArray(parsed?.newEvents) ? parsed.newEvents : [];
                }

                const body = await res.text();
                lastError = new Error(`Gemini API error ${res.status} (${model}): ${body.slice(0, 300)}`);

                if (RETRYABLE_STATUSES.has(res.status) && attempt < maxAttempts) {
                    const waitMs = attempt === 1 ? 4000 : 10000;
                    console.warn(`  [Retry] ${model} returned ${res.status} (attempt ${attempt}/${maxAttempts}), waiting ${waitMs / 1000}s...`);
                    await sleep(waitMs);
                    continue;
                }

                // 404 or exhausted transient retries -> try next fallback model if available
                if (res.status === 404 || RETRYABLE_STATUSES.has(res.status)) {
                    console.warn(`  [Fallback] ${model} failed with ${res.status}; trying next model if available.`);
                    break;
                }

                throw lastError;
            } catch (err) {
                lastError = err;
                const isAbortOrNetwork = err.name === 'AbortError' || err.cause?.code || !String(err.message).startsWith('Gemini API error');
                if (isAbortOrNetwork && attempt < maxAttempts) {
                    const waitMs = attempt === 1 ? 4000 : 10000;
                    console.warn(`  [Retry] ${model} network/timeout (${err.message}), waiting ${waitMs / 1000}s...`);
                    await sleep(waitMs);
                    continue;
                }
                if (!isAbortOrNetwork) throw err;
            } finally {
                clearTimeout(timer);
            }
        }
    }

    throw lastError || new Error('All Gemini models failed.');
}

function validateAndFilterNewEvents(candidates, existingEvents, todayStr) {
    const seenIds = new Set(existingEvents.map((e) => e.id));
    const seenTitles = new Set(existingEvents.map((e) => normalizeTitle(e.title)));
    const seenUrlDates = new Set(
        existingEvents
            .filter((e) => e.url)
            .map((e) => `${e.url}|${e.startDate}|${e.endDate}`)
    );

    const accepted = [];
    const now = Date.now();

    for (const item of candidates) {
        if (!item || typeof item !== 'object') continue;
        const title = String(item.title || '').trim();
        const category = VALID_CATEGORIES.has(item.category) ? item.category : 'event';
        const startDate = item.startDate;
        let endDate = item.endDate || startDate;

        if (!title || title.length > 160) continue;
        if (!isValidDateStr(startDate) || !isValidDateStr(endDate)) continue;
        if (endDate < startDate) endDate = startDate;

        const url = sanitizeUrl(item.url);
        const description = typeof item.description === 'string' ? item.description.trim().slice(0, 400) : '';
        const id = (typeof item.id === 'string' && /^[a-zA-Z0-9_-]{4,64}$/.test(item.id))
            ? item.id
            : makeSlugId(title, startDate);

        const normTitle = normalizeTitle(title);
        const urlDateKey = url ? `${url}|${startDate}|${endDate}` : '';

        if (seenIds.has(id) || seenTitles.has(normTitle) || (urlDateKey && seenUrlDates.has(urlDateKey))) {
            continue;
        }

        seenIds.add(id);
        seenTitles.add(normTitle);
        if (urlDateKey) seenUrlDates.add(urlDateKey);

        accepted.push({
            id,
            title,
            category,
            startDate,
            endDate,
            ...(description ? { description } : {}),
            ...(url ? { url } : {}),
            addedAt: todayStr,
            createdAt: now + accepted.length,
            source: 'auto'
        });
    }

    return accepted;
}

async function main() {
    const raw = await fs.readFile(EVENTS_FILE, 'utf8');
    const store = JSON.parse(raw);
    const existingEvents = Array.isArray(store.events) ? store.events : [];
    const todayStr = getJstTodayStr();
    const nowIso = new Date().toISOString();

    const sources = getSources();
    console.log(`Checking ${sources.length} official source(s) at ${nowIso} (JST ${todayStr})...`);
    const fetchedPages = await fetchSources(sources);
    for (const p of fetchedPages) {
        if (p.ok) {
            console.log(`  [OK] ${p.url} (text: ${p.text.length} chars, links: ${p.linksCount || 0})`);
        } else {
            console.log(`  [NG] ${p.url} (${p.error})`);
        }
    }

    let newEvents = [];
    if (geminiApiKey) {
        console.log(`Gemini key check: length=${geminiApiKey.length}, prefixAIza=${geminiApiKey.startsWith('AIza')}, model=${geminiModel}`);
        const candidates = await extractNewEventsWithGemini(fetchedPages, existingEvents, todayStr);
        newEvents = validateAndFilterNewEvents(candidates, existingEvents, todayStr);
    } else {
        console.log('GEMINI_API_KEY is not set; skipping AI extraction and refreshing lastCheckAt only.');
    }

    const updatedStore = {
        updatedAt: newEvents.length > 0 ? nowIso : (store.updatedAt || nowIso),
        lastCheckAt: nowIso,
        lastAddedCount: newEvents.length,
        events: [...existingEvents, ...newEvents]
    };

    console.log(`Result: ${newEvents.length} new event(s) added. Total events: ${updatedStore.events.length}.`);
    if (newEvents.length > 0) {
        console.log('Added events:', newEvents.map((e) => `${e.startDate} ${e.title}`).join(' / '));
    }

    if (!isDryRun) {
        await fs.writeFile(EVENTS_FILE, JSON.stringify(updatedStore, null, 2) + '\n', 'utf8');
        console.log(`Updated ${EVENTS_FILE}`);
    } else {
        console.log('Dry-run mode: events.json was not modified.');
    }
}

main().catch((err) => {
    console.error('Fatal error in fetch_schedule.mjs:', err);
    process.exit(1);
});
