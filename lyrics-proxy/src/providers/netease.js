/**
 * NetEase Cloud Music (网易云音乐)
 *
 * Mirrors Feishin's Electron provider
 * (src/main/features/core/lyrics/netease.ts) with two deliberate additions:
 *
 *  1. The legacy `/api/search/get` endpoint now returns unrelated results for
 *     many queries when the caller is outside mainland China. The newer
 *     `/api/cloudsearch/pc` endpoint (plain form POST, no weapi/eapi
 *     encryption) still returns correct matches, so it is tried first and the
 *     legacy endpoint is kept as a fallback.
 *  2. Translation request handling lives here because only this side can see
 *     the `tlyric` payload.
 *
 * Both the search and lyric endpoints require a `Referer` header, which is
 * exactly why a browser cannot call them directly and a proxy is needed.
 */

import { normalizeLrcTimestamps } from '../../../src/shared/utils/lrc.ts';
import {
    BROWSER_USER_AGENT,
    baseUrl,
    fetchJson,
    fetchWithTimeout,
    timeoutMs,
    UpstreamError,
} from '../lib/http.js';

const DEFAULT_BASE = 'https://music.163.com';
const SEARCH_LIMIT = 5;

function neteaseHeaders(extra = {}) {
    return {
        Referer: 'https://music.163.com/',
        'User-Agent': BROWSER_USER_AGENT,
        ...extra,
    };
}

async function cloudSearch(base, query, env) {
    const url = `${base}/api/cloudsearch/pc`;
    const body = new URLSearchParams({
        limit: String(SEARCH_LIMIT),
        offset: '0',
        s: query,
        total: 'true',
        type: '1',
    }).toString();

    const data = await fetchJson(
        url,
        {
            body,
            headers: neteaseHeaders({ 'Content-Type': 'application/x-www-form-urlencoded' }),
            method: 'POST',
        },
        timeoutMs(env),
    );

    return data?.result?.songs ?? [];
}

async function legacySearch(base, query, env) {
    const params = new URLSearchParams({
        limit: String(SEARCH_LIMIT),
        offset: '0',
        s: query,
        type: '1',
    });

    const data = await fetchJson(
        `${base}/api/search/get?${params.toString()}`,
        { headers: neteaseHeaders() },
        timeoutMs(env),
    );

    return data?.result?.songs ?? [];
}

/** Normalizes the cloudsearch (`ar`/`al`/`dt`) and legacy (`artists`/`album`/`duration`) shapes. */
function normalizeSong(song) {
    if (!song || song.id == null) return null;

    const artists = song.ar ?? song.artists ?? [];
    const artist = Array.isArray(artists)
        ? artists
              .map((entry) => entry?.name)
              .filter(Boolean)
              .join(', ')
        : '';

    const album = song.al ?? song.album ?? null;

    return {
        album: album?.name ?? '',
        artist,
        duration: typeof song.dt === 'number' ? song.dt / 1000 : (song.duration ?? 0) / 1000,
        id: String(song.id),
        isSync: null,
        name: song.name ?? '',
    };
}

export async function search(params, env) {
    const query = [params.artist, params.name].filter(Boolean).join(' ').trim();
    if (!query) return [];

    const base = baseUrl(env, 'NETEASE_BASE_URL', DEFAULT_BASE);

    let songs = [];
    try {
        songs = await cloudSearch(base, query, env);
    } catch {
        songs = [];
    }

    if (songs.length === 0) {
        try {
            songs = await legacySearch(base, query, env);
        } catch {
            songs = [];
        }
    }

    return songs.map(normalizeSong).filter(Boolean);
}

export async function get(id, env, options = {}) {
    if (!id) return null;

    const base = baseUrl(env, 'NETEASE_BASE_URL', DEFAULT_BASE);
    const params = new URLSearchParams({ id: String(id), kv: '-1', lv: '-1', tv: '-1' });
    const url = `${base}/api/song/lyric?${params.toString()}`;

    const res = await fetchWithTimeout(url, { headers: neteaseHeaders() }, timeoutMs(env));
    if (!res.ok) {
        throw new UpstreamError(`upstream responded ${res.status} for song/lyric`, res.status);
    }

    const data = await res.json();
    // NetEase ships `[mm:ss:cc]` for much of its catalogue; every consumer
    // (the app, 音流, an exported .lrc) expects the dot form, so convert once
    // here instead of in each caller.
    const original = normalizeLrcTimestamps(data?.lrc?.lyric || '');
    if (!original) return null;

    if (!options.translate) return original;

    return mergeLyrics(original, normalizeLrcTimestamps(data?.tlyric?.lyric ?? ''), options.translateFormat);
}

/**
 * Port of mergeLyrics() from Feishin's Electron provider. Translations are
 * appended to the matching timestamp and joined with the `_BREAK_` delimiter
 * the renderer expects.
 *
 * `format` selects the bilingual convention:
 *   feishin (default)  [00:01.00]歌词_BREAK_翻译
 *   lines              [00:01.00]歌词\n[00:01.00]翻译
 * Feishin wants the delimiter; 音流 documents the two-line form (and its own
 * `歌词「翻译」` form) and has no idea what `_BREAK_` means.
 */
export function mergeLyrics(original, translated, format = 'feishin') {
    if (!original) return null;
    if (!translated) return original;

    const lrcLineRegex = /^\[([^\]]+)\](.*)$/;
    // `[mm:ss.xx]` is the norm, but uploads also ship `[mm:ss:cc]`, which a
    // strict minute:second pattern silently skipped - dropping every
    // translation of that song.
    const isTimestamp = (token) => /^\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?$/.test(token);

    const translatedMap = new Map();
    for (const line of translated.split('\n')) {
        const match = line.match(lrcLineRegex);
        if (!match || !isTimestamp(match[1])) continue;
        const text = match[2].trim();
        if (text) translatedMap.set(match[1], text);
    }

    return original
        .split('\n')
        .flatMap((line) => {
            const match = line.match(lrcLineRegex);
            if (!match || !isTimestamp(match[1])) return [line];
            const translatedText = translatedMap.get(match[1]);
            const originalText = match[2].trim();
            if (!translatedText || !originalText || translatedText === originalText) return [line];
            if (format === 'lines') {
                return [`[${match[1]}]${originalText}`, `[${match[1]}]${translatedText}`];
            }
            return [`[${match[1]}]${originalText}_BREAK_${translatedText}`];
        })
        .join('\n');
}
