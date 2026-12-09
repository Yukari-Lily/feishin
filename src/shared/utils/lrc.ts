/**
 * The one place that understands LRC.
 *
 * Display, quality scoring and the "is this synced" flag used to parse the same
 * file three different ways, which is how a NetEase upload written as
 * `[00:13:68]` could count as sixty lines of lyrics while the player rendered
 * two. Everything timestamp related goes through this module now.
 */

export type LrcLine = {
    /** Milliseconds from the start of the track. */
    startMs: number;
    text: string;
};

// `[mm:ss.SSS]` is the documented form, `[mm:ss:cc]` (centiseconds) is what
// NetEase ships for much of its catalogue, and `[mm:ss]` shows up in hand made
// files. The separator decides what the fraction means.
const TIMESTAMP = /^(\d{1,3}):(\d{1,2})(?:([.:])(\d{1,3}))?$/;

// `[SSS,???]` is the karaoke shape NetEase returns for some tracks.
const KARAOKE = /^(\d+),(\d+)$/;

const LEADING_BRACKETS = /^(?:\[[^\]]*\])+/;

const INLINE_KARAOKE_CUE = /\(\d+,\d+\)/g;

/** Credits are not lines anyone sings. */
const CREDIT_LINE =
    /^(?:(?:作词|作曲|编曲|編曲|作詞|词|曲|詞|翻译|翻譯|制作|製作|演唱|歌手|监制|混音|录音|母带|出品|发行|版权|lyrics?|composer|arranger|producer|vocal|written\s+by)\s*[:：]|纯音乐|純音樂|此歌曲为没有填词的纯音乐|暂无歌词|暫無歌詞|no lyrics|instrumental\s*$)/i;

const timestampMs = (token: string): null | number => {
    const match = TIMESTAMP.exec(token);
    if (!match) return null;

    const [, minute, second, separator, fraction] = match;
    // `.` counts milliseconds, `:` counts centiseconds.
    const fractionMs = fraction
        ? separator === ':'
            ? Number(fraction.slice(0, 2).padEnd(2, '0')) * 10
            : Number(fraction.padEnd(3, '0'))
        : 0;

    return (Number(minute) * 60 + Number(second)) * 1000 + fractionMs;
};

/**
 * Splits the timestamp prefix off a line.
 *
 * A line may carry several (`[00:01.00][00:31.00]chorus`), which is how
 * repeats are written; the caller decides whether that means one entry or two.
 */
const splitTimestamps = (
    line: string,
): { rest: string; timestamps: { startMs: number; token: string }[] } => {
    const timestamps: { startMs: number; token: string }[] = [];
    let cursor = 0;

    while (line[cursor] === '[') {
        const close = line.indexOf(']', cursor);
        if (close === -1) break;

        const token = line.slice(cursor + 1, close);
        const startMs = timestampMs(token);
        if (startMs === null) break;

        timestamps.push({ startMs, token });
        cursor = close + 1;
    }

    return { rest: line.slice(cursor), timestamps };
};

const stripBrackets = (line: string): string =>
    line.replace(LEADING_BRACKETS, '').replace(INLINE_KARAOKE_CUE, '').trim();

/** Parses an LRC body into timed lines, one entry per timestamp. */
export const parseLrc = (lyrics: string): LrcLine[] => {
    const parsed: LrcLine[] = [];

    for (const raw of lyrics.split('\n')) {
        const { rest, timestamps } = splitTimestamps(raw.replace(/\r$/, ''));
        if (timestamps.length === 0) continue;

        const body = stripBrackets(rest);
        if (!body) continue;

        for (const timestamp of timestamps) {
            parsed.push({ startMs: timestamp.startMs, text: body });
        }
    }

    return parsed;
};

/** Lines that would actually be sung, credits and metadata excluded. */
export const lrcContentLines = (lyrics: string): string[] =>
    lyrics
        .split('\n')
        .map((line) => stripBrackets(line.replace(/\r$/, '')))
        .filter((line) => line && !CREDIT_LINE.test(line));

/**
 * True when the file carries a translation.
 *
 * Providers express that two ways: Feishin's `_BREAK_` delimiter, or the second
 * line repeating the timestamp (`[00:01.00]歌 / [00:01.00]translation`), which
 * is what 音流 documents and what the proxy emits for it.
 */
export const hasTranslation = (lyrics: string): boolean => {
    if (lyrics.includes('_BREAK_')) return true;

    const timed = parseLrc(lyrics);
    return new Set(timed.map((line) => line.startMs)).size < timed.length;
};

/** 0 when the body is not lyrics, 1 for a body, 2 when it carries a translation. */
export const lyricsQuality = (lyrics: string): number =>
    lrcContentLines(lyrics).length < 3 ? 0 : hasTranslation(lyrics) ? 2 : 1;

/** True when the file has at least one usable timestamp. */
export const isSyncedLyrics = (lyrics: string): boolean => parseLrc(lyrics).length > 0;

/**
 * Rewrites the non standard `[mm:ss:cc]` to `[mm:ss.cc]`, the only form every
 * player agrees on. Other timestamps are left exactly as written.
 */
export const normalizeLrcTimestamps = (lyrics: string): string =>
    lyrics
        .split('\n')
        .map((line) =>
            line.replace(/\[([^\]]*)\]/g, (whole, token: string) => {
                const match = TIMESTAMP.exec(token);
                if (!match || match[3] !== ':') return whole;

                // Centiseconds stay centiseconds: `[00:23:68]` -> `[00:23.68]`.
                const fraction = (match[4] ?? '').padStart(2, '0');
                return `[${match[1].padStart(2, '0')}:${match[2].padStart(2, '0')}.${fraction}]`;
            }),
        )
        .join('\n');

/** Parses a `[SSS,???]` karaoke body, the other shape NetEase uses. */
export const parseKaraokeLyrics = (lyrics: string): LrcLine[] => {
    const parsed: LrcLine[] = [];

    for (const raw of lyrics.split('\n')) {
        const line = raw.replace(/\r$/, '');
        const match = /^\[([^\]]*)\]/.exec(line);
        if (!match) continue;

        const karaoke = KARAOKE.exec(match[1]);
        if (!karaoke) continue;

        const text = stripBrackets(line).replace(/\s,/g, ',').replace(/\s\./g, '.');
        if (!text) continue;

        parsed.push({ startMs: Number(karaoke[1]), text });
    }

    return parsed;
};
