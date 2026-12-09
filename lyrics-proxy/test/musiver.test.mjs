import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { callWorker, installCache, mockFetch } from './helpers.mjs';

const NETEASE_LRC = '[00:01.00]网易云一\n[00:02.00]网易云二\n[00:03.00]网易云三';
const LRCLIB_LRC = '[00:01.00]lrclib 一\n[00:02.00]lrclib 二\n[00:03.00]lrclib 三';

const NETEASE_SEARCH = {
    result: {
        songs: [
            {
                al: { name: '透明夜' },
                ar: [{ name: 'Kotoha' }],
                dt: 240000,
                id: 1994492983,
                name: 'Ζ・刻をこえて',
            },
        ],
    },
};

const NETEASE_LYRIC = { lrc: { lyric: NETEASE_LRC }, tlyric: { lyric: '' } };

/** NetEase ships `[mm:ss:cc]`, and this song has a translation. */
const NETEASE_TRANSLATED = {
    lrc: { lyric: '[00:23:17]日语一\n[00:28:51]日语二\n[00:32:83]日语三' },
    tlyric: { lyric: '[00:23:17]中文一' },
};

const LRCLIB_SEARCH = [
    {
        artistName: 'Kotoha',
        duration: 240,
        id: 42,
        name: 'Z・刻をこえて',
        syncedLyrics: LRCLIB_LRC,
    },
];

let originalFetch;

beforeEach(() => {
    originalFetch = globalThis.fetch;
    installCache();
});

afterEach(() => {
    globalThis.fetch = originalFetch;
});

function bothSources(overrides = {}) {
    return mockFetch([
        {
            match: 'music.163.com/api/cloudsearch/pc',
            respond: overrides.neteaseSearch ?? NETEASE_SEARCH,
        },
        { match: 'music.163.com/api/song/lyric', respond: overrides.neteaseLyric ?? NETEASE_LYRIC },
        { match: 'lrclib.net/api/search', respond: overrides.lrclibSearch ?? LRCLIB_SEARCH },
        {
            match: 'lrclib.net/api/get/',
            respond: { syncedLyrics: overrides.lrclibLyric ?? LRCLIB_LRC },
        },
    ]);
}

describe('音流 custom API adapter', () => {
    it('answers a lookup on the mount point with the lyrics body', async () => {
        bothSources();

        const { headers, status, text } = await callWorker(
            '/?title=Ζ・刻をこえて&artist=Kotoha&album=透明夜&duration=240',
        );

        assert.equal(status, 200);
        assert.match(headers.get('content-type'), /text\/plain/);
        assert.equal(text, NETEASE_LRC);
        assert.match(headers.get('x-lyrics-source'), /^netease\//);
    });

    it('looks the lyric up by metadata instead of the file path', async () => {
        const calls = bothSources();

        await callWorker('/?title=Z・刻をこえて&artist=Kotoha&path=/music/a.flac');

        assert.ok(calls.some((call) => call.url.includes('/api/cloudsearch/pc')));
        assert.ok(calls.some((call) => call.url.includes('lrclib.net/api/search')));
    });

    it('serves the explicit /musiver route as well', async () => {
        mockFetch([
            { match: 'lrclib.net/api/search', respond: LRCLIB_SEARCH },
            { match: 'lrclib.net/api/get/', respond: { syncedLyrics: LRCLIB_LRC } },
        ]);

        const { status, text } = await callWorker('/musiver?title=Z・刻をこえて&artist=Kotoha', {
            env: { ENABLED_SOURCES: 'lrclib' },
        });

        assert.equal(status, 200);
        assert.equal(text, LRCLIB_LRC);
    });

    it('prefers NetEase when both sources score the same', async () => {
        bothSources({
            lrclibSearch: [{ ...LRCLIB_SEARCH[0], name: 'Ζ・刻をこえて' }],
        });

        const { headers } = await callWorker('/?title=Ζ・刻をこえて&artist=Kotoha');

        assert.match(headers.get('x-lyrics-source'), /^netease\//);
    });

    it('drops a fragment instead of serving it', async () => {
        bothSources({ neteaseLyric: { lrc: { lyric: '[00:01.00]只有一句' }, tlyric: { lyric: '' } } });

        const { headers, status, text } = await callWorker('/?title=Z・刻をこえて&artist=Kotoha');

        // NetEase outranked LRCLib, but two lines are not lyrics: the next
        // candidate wins instead, and it is a full body.
        assert.equal(status, 200);
        assert.equal(text, LRCLIB_LRC);
        assert.match(headers.get('x-lyrics-source'), /^lrclib\//);
    });

    it('falls back to the bare title without the artist', async () => {
        mockFetch([
            {
                match: 'music.163.com/api/cloudsearch/pc',
                respond: (url, init) => {
                    const searched = new URLSearchParams(init.body).get('s') ?? '';
                    if (searched.includes('森口博子')) return { result: { songs: [] } };
                    return {
                        result: {
                            songs: [
                                {
                                    al: { name: 'RE:I AM' },
                                    ar: [{ name: 'Aimer' }],
                                    dt: 345000,
                                    id: 26116000,
                                    name: 'RE:I AM',
                                },
                            ],
                        },
                    };
                },
            },
            { match: 'music.163.com/api/song/lyric', respond: NETEASE_LYRIC },
            { match: 'lrclib.net/api/search', respond: [] },
        ]);

        const { headers, status } = await callWorker(
            '/?title=RE:I AM / with TSUKEMEN&artist=森口博子',
            { env: { ENABLED_SOURCES: 'netease' } },
        );

        assert.equal(status, 200);
        assert.equal(headers.get('x-lyrics-source'), 'netease/26116000');
    });

    it('widens the search when the duration excludes everything', async () => {
        bothSources();

        const { status, text } = await callWorker(
            '/?title=Ζ・刻をこえて&artist=Kotoha&duration=999',
        );

        assert.equal(status, 200);
        assert.equal(text, NETEASE_LRC);
    });

    it('does not count credits as lyrics', async () => {
        bothSources({
            neteaseLyric: {
                lrc: { lyric: '[00:00.00] 作词 : べあと\n[00:01.00] 作曲 : T-J\n[00:02.00] 编曲 : べあと' },
                tlyric: { lyric: '' },
            },
        });

        const { headers, text } = await callWorker('/?title=Ζ・刻をこえて&artist=Kotoha');

        assert.equal(text, LRCLIB_LRC);
        assert.match(headers.get('x-lyrics-source'), /^lrclib\//);
    });

    it('falls back to the next candidate when a lookup fails', async () => {
        bothSources({ neteaseLyric: { lrc: { lyric: null } } });

        const { headers, status } = await callWorker('/?title=Z・刻をこえて&artist=Kotoha');

        assert.equal(status, 200);
        assert.match(headers.get('x-lyrics-source'), /^lrclib\//);
    });

    it('answers 404 instead of serving an unrelated song', async () => {
        bothSources({
            lrclibSearch: [{ ...LRCLIB_SEARCH[0], artistName: 'Someone Else', name: 'Another Song' }],
            neteaseSearch: { result: { songs: [] } },
        });

        const { status, text } = await callWorker('/?title=Z・刻をこえて&artist=Kotoha');

        assert.equal(status, 404);
        assert.equal(text, '');
    });

    it('returns the ranked candidates as a list when the client pages', async () => {
        bothSources();

        const { body, headers, status } = await callWorker(
            '/?title=Ζ・刻をこえて&artist=Kotoha&duration=240&limit=10&offset=0',
        );

        assert.equal(status, 200);
        assert.match(headers.get('content-type'), /application\/json/);
        assert.equal(headers.get('x-lyrics-mode'), 'list');
        assert.equal(body.length, 2);
        assert.deepEqual(Object.keys(body[0]).sort(), ['artist', 'id', 'lyrics', 'title']);
        assert.match(body[0].id, /^netease\//);
    });

    it('puts the translated candidate first', async () => {
        bothSources({ neteaseLyric: NETEASE_TRANSLATED });

        const { body } = await callWorker(
            '/?title=Ζ・刻をこえて&artist=Kotoha&duration=240&limit=10&offset=0',
        );

        assert.match(body[0].id, /^netease\//);
        assert.match(body[0].lyrics, /中文一/);
    });

    it('pages the list and answers an empty page past the end', async () => {
        bothSources();

        const page = await callWorker('/?title=Z・刻をこえて&artist=Kotoha&limit=10&offset=5');

        assert.equal(page.status, 200);
        assert.deepEqual(page.body, []);
    });

    it('keeps the translation on the same timestamp, as 音流 documents', async () => {
        bothSources({ neteaseLyric: NETEASE_TRANSLATED });

        const { text } = await callWorker('/?title=Z・刻をこえて&artist=Kotoha', {
            env: { ENABLED_SOURCES: 'netease' },
        });

        // `[mm:ss:cc]` is normalized on the way out, and the translation
        // repeats the timestamp instead of using Feishin's `_BREAK_`.
        assert.equal(text, '[00:23.17]日语一\n[00:23.17]中文一\n[00:28.51]日语二\n[00:32.83]日语三');
    });

    it('keeps the status page for a query that is not a lookup', async () => {
        bothSources();

        const { body, status } = await callWorker('/?duration=240');

        assert.equal(status, 200);
        assert.ok(body.endpoints['/search']);
    });

    it('keeps the status page for a bare mount point', async () => {
        const { body, status } = await callWorker('/');

        assert.equal(status, 200);
        assert.equal(body.service, 'feishin-lyrics-worker');
    });
});
