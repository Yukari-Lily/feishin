import type { LyricSearchQuery } from '/@/shared/types/domain-types';

import { isSyncedLyrics, lrcContentLines, lyricsQuality } from '/@/shared/utils/lrc';
import {
    candidateScore,
    compareCandidates,
    coreTitle,
    isSameRecording,
    LYRIC_MATCH_THRESHOLD,
    normalizeLyricArtist,
} from '/@/shared/utils/lyrics-score';

export { LYRIC_MATCH_THRESHOLD, lrcContentLines as lyricContentLines, normalizeLyricArtist };

const MAX_INSPECTED_CANDIDATES = 10;

/** Below this distance the first search is trusted and no widening is spent. */
const CONFIDENT_SCORE = 0.25;

type LyricCandidate = {
    artist: string;
    duration?: number;
    hasTranslation?: boolean;
    id: string;
    isSync: boolean | null;
    lyrics?: null | string;
    lyricsQuality?: number;
    name: string;
    score?: number;
    source: string;
};

export const compareLyricCandidates = compareCandidates;

export function getLyricsQuality(lyrics: null | string | undefined): number {
    return lyrics ? lyricsQuality(lyrics) : 0;
}

export async function inspectLyricCandidates<T extends LyricCandidate>(
    results: T[],
    get: (hit: T) => Promise<null | string>,
): Promise<T[]> {
    // Every inspected candidate costs a lyrics request, so cap the fan-out.
    const candidates = results
        .filter((hit) => (hit.score ?? 1) <= LYRIC_MATCH_THRESHOLD)
        .slice(0, MAX_INSPECTED_CANDIDATES);
    const inspected = await Promise.all(
        candidates.map(async (hit) => {
            const lyrics = await get(hit);
            return {
                ...hit,
                hasTranslation: lyrics?.includes('_BREAK_') ?? hit.hasTranslation,
                isSync: lyrics ? isSyncedLyrics(lyrics) : hit.isSync,
                lyrics,
                lyricsQuality: getLyricsQuality(lyrics),
            } as T;
        }),
    );
    const longest = Math.max(
        0,
        ...inspected.map((hit) => lrcContentLines(hit.lyrics ?? '').length),
    );
    const byId = new Map(
        inspected.map((hit) => {
            // A fragment should not beat a full version just because it has a translation.
            if (lrcContentLines(hit.lyrics ?? '').length < longest / 2) hit.lyricsQuality = 0;
            return [`${hit.source}:${hit.id}`, hit];
        }),
    );
    return results
        .map((hit) => byId.get(`${hit.source}:${hit.id}`) ?? hit)
        .sort(compareLyricCandidates);
}

export function orderSearchResults<T extends LyricCandidate>({
    params,
    results,
}: {
    params: LyricSearchQuery;
    results: T[];
}): T[] {
    return results
        .map((item) => ({
            ...item,
            recordingMatch: isSameRecording(params, item),
            score: candidateScore(params, item),
        }))
        .sort(compareLyricCandidates);
}

export async function searchLyricCandidates<T extends LyricCandidate>(
    params: LyricSearchQuery,
    search: (query: LyricSearchQuery) => Promise<T[]>,
): Promise<T[]> {
    const results = await search({ ...params, artist: normalizeLyricArtist(params.artist ?? '') });
    let ranked = orderSearchResults({ params, results });
    // A confident hit needs no help; anything weaker may only exist under the
    // other spelling of the title (a collaborator suffix, a cover artist).
    if (params.name && params.artist && (ranked[0]?.score ?? 1) > CONFIDENT_SCORE) {
        // Two widenings, because they find different things: dropping the artist
        // finds the same title performed by someone else (`RE:I AM / with
        // TSUKEMEN` by the cover artist), dropping the collaborator finds the
        // original title the providers actually index.
        const wideQueries = [
            { ...params, artist: '' },
            { ...params, artist: '', name: coreTitle(params.name) },
        ];
        const fallbackRanked: T[] = [];
        for (const query of wideQueries) {
            fallbackRanked.push(...orderSearchResults({ params, results: await search(query) }));
        }

        const unique = new Map(ranked.map((hit) => [`${hit.source}:${hit.id}`, hit]));
        for (const hit of fallbackRanked) {
            const key = `${hit.source}:${hit.id}`;
            const current = unique.get(key);
            if (!current || compareLyricCandidates(hit, current) < 0) unique.set(key, hit);
        }
        ranked = [...unique.values()].sort(compareLyricCandidates);
    }
    return ranked;
}
