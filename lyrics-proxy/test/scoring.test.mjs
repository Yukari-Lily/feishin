import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    candidateScore,
    compareCandidates,
    isSameRecording,
    LYRIC_MATCH_THRESHOLD,
} from '../../src/shared/utils/lyrics-score.ts';

const query = { artist: '森口博子', name: 'フリージア / with 塩谷哲' };

describe('candidate scoring', () => {
    it('sees through a collaborator appended to the title', () => {
        const score = candidateScore(query, { artist: '森口博子', name: 'フリージア' });

        assert.ok(score <= LYRIC_MATCH_THRESHOLD, `expected a match, got ${score}`);
    });

    it('sees through a performer and its reading appended to the title', () => {
        const score = candidateScore(query, {
            artist: '森口博子',
            name: 'フリージア - 森口博子 (はなむら ひろみ)',
        });

        assert.ok(score <= LYRIC_MATCH_THRESHOLD, `expected a match, got ${score}`);
    });

    it('still rejects a different song by the same artist', () => {
        const score = candidateScore(query, {
            artist: '森口博子',
            name: "CAT'S EYE / with マーティ・フリードマン",
        });

        assert.ok(score > LYRIC_MATCH_THRESHOLD, `expected a miss, got ${score}`);
    });

    it('treats an edition suffix as the same song', () => {
        const base = { artist: 'Rick Astley', name: 'Never Gonna Give You Up' };
        const remaster = { artist: 'Rick Astley', name: 'Never Gonna Give You Up (2022 Remaster)' };

        assert.equal(candidateScore(base, base), 0);
        // A remaster is the same recording with the same lyrics; the parenthetical
        // is an edition label, not a different title.
        assert.equal(candidateScore(base, remaster), 0);
    });

    it('accepts an exact title whose artist is written in another script', () => {
        const romanized = {
            artist: '森口博子',
            duration: 320,
            name: 'RE:I AM / with TSUKEMEN',
        };

        // `森口博子` and `Hiroko Moriguchi feat. TSUKEMEN` share no character,
        // but the title's collaborator does appear on the candidate.
        const score = candidateScore(romanized, {
            artist: 'Hiroko Moriguchi feat. TSUKEMEN',
            duration: 320,
            name: 'RE:I AM / with TSUKEMEN',
        });

        assert.ok(score <= LYRIC_MATCH_THRESHOLD, `expected a match, got ${score}`);
        assert.ok(score > 0, 'a corroborated match must stay behind a full one');
    });

    it('does not let another artist ride an exact title', () => {
        const queryRei = { artist: '森口博子', duration: 320, name: 'RE:I AM / with TSUKEMEN' };

        const aimer = { artist: 'Aimer', duration: 285, name: 'RE:I AM' };

        assert.equal(candidateScore(queryRei, aimer), 1);
    });

    it('treats a version mismatch as unmatchable', () => {
        const remix = { artist: 'Rick Astley', name: 'Never Gonna Give You Up (Remix)' };

        assert.equal(candidateScore(remix, { artist: 'Rick Astley', name: 'Never Gonna Give You Up' }), 1);
    });
});

describe('covers and romanised artists', () => {
    const cover = { artist: '森口博子', name: 'RE:I AM / with TSUKEMEN' };

    it('keeps an exact title with an unverifiable artist eligible', () => {
        const score = candidateScore(cover, { artist: 'Aimer', name: 'RE:I AM' });

        assert.ok(score <= LYRIC_MATCH_THRESHOLD, `expected a match, got ${score}`);
    });

    it('ranks a corroborated candidate above an unverifiable one', () => {
        const bare = candidateScore(cover, { artist: 'Aimer', name: 'RE:I AM' });
        const named = candidateScore(cover, {
            artist: 'Hiroko Moriguchi',
            name: 'RE:I AM / with TSUKEMEN',
        });

        assert.ok(named < bare, `expected ${named} < ${bare}`);
    });

    it('still prefers the same artist', () => {
        const same = candidateScore(cover, { artist: '森口博子', name: 'RE:I AM' });

        assert.equal(same, 0);
    });
});

describe('same recording', () => {
    it('recognises the cover by its length', () => {
        assert.equal(
            isSameRecording(
                { duration: 375, name: 'RE:I AM / with TSUKEMEN' },
                { duration: 376, name: 'RE:I AM', artist: 'Hiroko Moriguchi' },
            ),
            true,
        );
        assert.equal(
            isSameRecording({ duration: 375 }, { duration: 344, name: 'RE:I AM', artist: 'Aimer' }),
            false,
        );
    });

    it('outranks a translated candidate from another edit', () => {
        const sameRecording = {
            ...{ isSync: true, score: 0.3, source: 'lrclib.net' },
            lyricsQuality: 1,
            recordingMatch: true,
        };
        const translated = {
            isSync: true,
            lyricsQuality: 2,
            recordingMatch: false,
            score: 0.5,
            source: 'NetEase',
        };

        assert.ok(compareCandidates(sameRecording, translated) < 0);
    });
});

describe('candidate ordering', () => {
    const base = { isSync: true, lyricsQuality: 1, score: 0, source: 'lrclib.net' };

    it('puts a better body first', () => {
        const translated = { ...base, lyricsQuality: 2 };
        assert.ok(compareCandidates(translated, base) < 0);
    });

    it('prefers NetEase when everything else is equal', () => {
        const netease = { ...base, source: 'NetEase' };
        assert.ok(compareCandidates(netease, base) < 0);
    });

    it('ranks an eligible candidate above a closer ineligible one', () => {
        const eligible = { ...base, score: 0.5 };
        const ineligible = { ...base, score: 0.9 };
        assert.ok(compareCandidates(eligible, ineligible) < 0);
    });
});
