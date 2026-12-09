/**
 * Music Player (音流 / musiver) 2.x "自定义 API" adapter.
 *
 * 音流 asks one stateless question and expects the lyrics themselves:
 *
 *   GET <base>?title=&artist=&album=&path=&duration=&offset=0&limit=10
 *
 * Two response shapes are part of the contract:
 *   text/plain        one lyrics body, used when no paging was asked for
 *   application/json  [ { id, title, artist, lyrics }, ... ] - the candidate
 *                     list its lyric search renders as swipeable cards, which
 *                     is how a source can offer a choice
 *
 * Ranking and LRC handling are deliberately *not* reimplemented here: the app's
 * own modules (`src/shared/utils/lyrics-score.ts`, `src/shared/utils/lrc.ts`)
 * are bundled into the function, so the proxy and the app cannot disagree about
 * what a good candidate is or where a lyric line starts. `path` is accepted and
 * ignored - the providers are queried by metadata, not by file.
 */

import {
    candidateScore,
    compareCandidates,
    coreTitle,
    isSameRecording,
    LYRIC_MATCH_THRESHOLD,
} from '../../src/shared/utils/lyrics-score.ts';
import { isSyncedLyrics, lrcContentLines, lyricsQuality } from '../../src/shared/utils/lrc.ts';
import { PROVIDERS, resolveEnabledSources } from './providers/index.js';

/** Tried in this order, so NetEase wins an exact tie, matching the app. */
const SOURCE_ORDER = ['netease', 'lrclib'];
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 12;
const MAX_ATTEMPTS = 16;
const BUDGET_MS = 20000;
/** Below this distance the first round is trusted and no widening is spent. */
const CONFIDENT_SCORE = 0.25;

function readParams(url) {
    const sp = url.searchParams;
    const duration = Number(sp.get('duration'));
    const limit = Number(sp.get('limit'));
    const offset = Number(sp.get('offset'));

    return {
        album: (sp.get('album') || '').trim() || undefined,
        artist: (sp.get('artist') || '').trim(),
        duration: Number.isFinite(duration) && duration > 0 ? duration : undefined,
        limit: Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), MAX_LIMIT) : DEFAULT_LIMIT,
        offset: Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0,
        // Paging is what the candidate-list shape exists for; a client that
        // asks without it is asking for one song.
        paged: sp.has('limit') || sp.has('offset'),
        title: (sp.get('title') || sp.get('name') || '').trim(),
    };
}

/** True when the query carries a music lookup, as opposed to a page load. */
export function isMusiverLookup(url) {
    const sp = url.searchParams;
    return Boolean(sp.get('title') || sp.get('name') || sp.get('artist'));
}

/**
 * Scores the search hits with the app's own ranking and drops the ones it would
 * never accept. Stable sort keeps the source order, so NetEase wins a tie.
 */
function rank(candidates, params) {
    const query = { artist: params.artist, duration: params.duration, name: params.title };

    return candidates
        .map((candidate) => ({
            ...candidate,
            recordingMatch: isSameRecording(query, candidate),
            score: candidateScore(query, candidate),
        }))
        .filter((candidate) => candidate.score <= LYRIC_MATCH_THRESHOLD)
        .sort((a, b) => a.score - b.score);
}

/**
 * A body shorter than half of the best candidate is a fragment, the same rule
 * `inspectLyricCandidates` applies before it lets a translation win.
 */
function fragmentCeiling(entries) {
    return Math.max(0, ...entries.map((entry) => lrcContentLines(entry.lyrics).length)) / 2;
}

/**
 * Fetches the lyrics of the best `wanted` distinct candidates.
 *
 * A provider that answers one query with several uploads of the same song would
 * fill every card with the same title, so a title/artist pair is collapsed per
 * source. The same song from another provider is kept: it is exactly the choice
 * the card list exists for. A failed lookup falls through to the next candidate
 * instead of costing the whole request.
 */
async function lookup({ candidates, deadline, env, wanted }) {
    const entries = [];
    const seen = new Set();
    const attempts = Math.min(wanted + 2, MAX_ATTEMPTS);
    let tried = 0;

    for (const candidate of candidates) {
        if (entries.length >= wanted || tried >= attempts) break;
        // Every candidate costs one upstream request; a stalled provider must
        // not turn the whole lookup into a 504.
        if (Date.now() > deadline) break;

        const key = `${candidate.slug}|${candidate.name}|${candidate.artist}`.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        tried += 1;

        try {
            const lyrics = await candidate.provider.get(candidate.id, env, {
                translate: true,
                translateFormat: 'lines',
            });
            if (!lyrics) continue;

            const quality = lyricsQuality(lyrics);
            if (quality === 0) continue;

            entries.push({
                artist: candidate.artist,
                id: `${candidate.slug}/${candidate.id}`,
                isSync: isSyncedLyrics(lyrics),
                lyrics,
                lyricsQuality: quality,
                recordingMatch: candidate.recordingMatch,
                score: candidate.score,
                source: candidate.provider.feishinSource,
                title: candidate.name,
            });
        } catch {
            // Try the next candidate.
        }
    }

    // The same comparison the app sorts its search results with: eligible,
    // best body, best metadata, likely translation, then timed at all.
    const ceiling = fragmentCeiling(entries);
    const ranked = entries
        .map((entry) =>
            lrcContentLines(entry.lyrics).length < ceiling
                ? { ...entry, lyricsQuality: 0 }
                : entry,
        )
        .sort(compareCandidates);

    return ranked.map(
        ({ isSync, lyricsQuality: _quality, recordingMatch: _match, score, source, ...entry }) => entry,
    );
}

function text(body, status) {
    return new Response(body, {
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        status,
    });
}

function list(entries) {
    return new Response(JSON.stringify(entries), {
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'X-Lyrics-Count': String(entries.length),
            'X-Lyrics-Mode': 'list',
        },
        status: 200,
    });
}

/**
 * Answers a 音流 lyric lookup.
 *
 * `withCache` is injected by the router (it owns the edge cache plumbing) so
 * this module stays free of the worker's request-scoped helpers.
 */
export async function handleMusiver({ ctx, env, url, withCache }) {
    const params = readParams(url);
    if (!params.title && !params.artist) {
        return text('missing "title" or "artist" parameter', 400);
    }

    const enabled = resolveEnabledSources(env);
    const sources = SOURCE_ORDER.filter((slug) => enabled.includes(slug));
    if (sources.length === 0) {
        return text('no lyric source enabled', 404);
    }

    const deadline = Date.now() + BUDGET_MS;

    return withCache({ ctx, env, key: url.toString() }, async () => {
        const candidates = [];
        const collect = async (query) => {
            for (const slug of sources) {
                if (Date.now() > deadline) break;
                const provider = PROVIDERS[slug];
                try {
                    const results = await provider.search(query, env);
                    for (const result of results) {
                        candidates.push({ ...result, provider, slug });
                    }
                } catch {
                    // One dead upstream must not fail the lookup; keep the others.
                }
            }
        };

        const search = { album: params.album, artist: params.artist, duration: params.duration, name: params.title };
        await collect(search);

        // A duration mismatch means "different recording", which is the right
        // default but leaves nothing at all when the client measured a
        // different master. Widen once, the way the app retries without an
        // artist, then rank normally.
        let ranked = rank(candidates, params);
        if (ranked.length === 0 && params.duration) {
            ranked = rank(candidates, { ...params, duration: undefined });
        }

        // A confident hit needs no help; anything weaker may only exist under the
        // other spelling of the title (a collaborator suffix, a cover artist).
        const confident = (ranked[0]?.score ?? 1) <= CONFIDENT_SCORE;

        // Still nothing: the title carries a collaborator and/or the artist is
        // written in another script, so the provider indexed neither. Retry the
        // two widenings the app uses - the same title without the artist finds a
        // cover, the bare title finds the original under another performer.
        if (!confident && Date.now() < deadline) {
            await collect({ artist: '', name: params.title });

            const bare = coreTitle(params.title);
            if (bare !== params.title && Date.now() < deadline) {
                await collect({ artist: '', name: bare });
            }

            ranked = rank(candidates, params);
        }

        const wanted = params.paged ? params.offset + params.limit : 1;
        const entries = await lookup({ candidates: ranked, deadline, env, wanted });

        if (params.paged) {
            const page = entries.slice(params.offset, params.offset + params.limit);
            return list(page);
        }

        if (entries.length === 0) return text('', 404);

        const response = text(entries[0].lyrics, 200);
        response.headers.set('X-Lyrics-Mode', 'single');
        response.headers.set('X-Lyrics-Source', entries[0].id);
        return response;
    });
}
