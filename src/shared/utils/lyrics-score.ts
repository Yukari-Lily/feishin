/**
 * How well a lyric candidate fits the song being played.
 *
 * One implementation, no dependencies: the desktop build, the web build and the
 * server side lyrics proxy all import this module, so a candidate that wins in
 * one place wins in the others. The score is a distance - 0 is a perfect match
 * and `LYRIC_MATCH_THRESHOLD` is the widest a pick may be.
 */

export const LYRIC_MATCH_THRESHOLD = 0.55;

/**
 * Two songs that end within two seconds of each other are the same recording far
 * more often than not, which is what decides whether a lyric's timeline can
 * possibly line up with the file being played.
 */
export const isSameRecording = (query: LyricQuery, hit: LyricHit): boolean =>
    Boolean(query.duration && hit.duration && Math.abs(query.duration - hit.duration) <= 2);

/** What an exact title with an unverifiable artist costs (still eligible). */
const UNVERIFIABLE_ARTIST_SCORE = 0.5;

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f]/;

const hasCjk = (value: string): boolean => CJK.test(value);

// Providers stylize the same title with lookalike capitals from other scripts:
// "Ζ・刻をこえて" (U+0396) vs "Z・刻をこえて" (U+005A). NFKC does not unify scripts.
const HOMOGLYPHS: Partial<Record<string, string>> = {
    Α: 'A',
    Β: 'B',
    Ε: 'E',
    Ζ: 'Z',
    Η: 'H',
    Ι: 'I',
    Κ: 'K',
    Μ: 'M',
    Ν: 'N',
    Ο: 'O',
    Ρ: 'P',
    Τ: 'T',
    Υ: 'Y',
    Χ: 'X',
    А: 'A',
    В: 'B',
    Е: 'E',
    Ѕ: 'S',
    І: 'I',
    Ј: 'J',
    К: 'K',
    М: 'M',
    Н: 'H',
    О: 'O',
    Р: 'P',
    С: 'C',
    Т: 'T',
    У: 'Y',
    Х: 'X',
};

export const normalizeMatchText = (value: string): string =>
    value
        .normalize('NFKC')
        .replace(/[\u0391-\u03a9\u0400-\u04ff]/g, (char) => HOMOGLYPHS[char] ?? char)
        .toLowerCase()
        .replace(/[\p{P}\p{Z}\p{S}]/gu, '');

const bigrams = (value: string): Map<string, number> => {
    const counts = new Map<string, number>();
    for (let index = 0; index < value.length - 1; index += 1) {
        const gram = value.slice(index, index + 2);
        counts.set(gram, (counts.get(gram) ?? 0) + 1);
    }
    return counts;
};

/**
 * 0 for the same string, 1 for unrelated ones, Sørensen-Dice over bigrams in
 * between. Real titles differ by a character or two between providers (an
 * edition suffix, a lookalike capital, a dashed artist list), which equality
 * cannot express and edit distance is too blunt for.
 */
export const textDistance = (left: string, right: string): number => {
    if (!left || !right) return 1;
    if (left === right) return 0;
    // `title` against `title (2022 Remaster)` is one edition apart, which the
    // bigram overlap understates; keep it close but always behind the exact one.
    if (left.includes(right) || right.includes(left)) return 0.1;
    if (left.length === 1 || right.length === 1) return 1;

    const a = bigrams(left);
    const b = bigrams(right);
    let shared = 0;
    for (const [gram, count] of a) {
        shared += Math.min(count, b.get(gram) ?? 0);
    }

    return 1 - (2 * shared) / (left.length - 1 + right.length - 1);
};

/** Best (lowest) distance between any query spelling and any candidate value. */
export const bestDistance = (query: string[], values: string[]): number => {
    let best = 1;

    for (const item of query) {
        for (const value of values) {
            const distance = textDistance(item, value);
            if (distance === 0) return 0;
            if (distance < best) best = distance;
        }
    }

    return best;
};

// Character (CV: performer) tags name the performer, not a different artist.
export const normalizeLyricArtist = (value: string): string =>
    value
        .normalize('NFKC')
        .replace(/[^,;/、・·()]+\(\s*cv\s*[:.]\s*([^()]+)\)/gi, '$1')
        .replace(/([^()]+)\(([^()]+)\)/g, (_match: string, group: string, members: string) =>
            /[,;/、・·]/.test(members) ? members : `${group}, ${members}`,
        )
        .replace(/\s*(?:[,&;/、・·]|\bfeat\.?|\bft\.?)\s*/gi, ', ')
        .trim();

export const artistAliases = (value: string): string[] => {
    const clean = normalizeLyricArtist(value);
    const members = clean.split(',').map(normalizeMatchText).filter(Boolean).sort();
    const group = value.normalize('NFKC').match(/^([^()]+)\(/)?.[1];

    return [...new Set([members.join(''), ...(group ? [normalizeMatchText(group)] : [])])];
};

/** Detects the "different recording" markers providers append to a title. */
export const lyricVersion = (name: string): string =>
    name
        .normalize('NFKC')
        .toLowerCase()
        .match(
            /\b(?:inst(?:rumental)?|off\s*vocal|karaoke|live|remix|cover|acoustic|tv\s*size)\b|伴奏|纯音乐/,
        )?.[0] ?? '';

/**
 * Title spellings worth comparing, most complete first.
 *
 * Providers append things that are not the title: a collaborator
 * (`フリージア / with 塩谷哲`), the performer and its reading
 * (`フリージア - 森口博子 (はなむら ひろみ)`), a parenthesised edition. Matching
 * only the full string turns the same song into a stranger.
 */
const titleVariants = (name: string): string[] => {
    const clean = name.normalize('NFKC');
    const candidates = [
        name,
        clean.replace(/\s*(?:\/|／)\s*(?:with|feat\.?|ft\.?)\s+.*$/i, ''),
        clean.replace(/\s+[-–—]\s+.*$/, ''),
        clean.replace(/\s*[(（][^()（）]*[)）]\s*$/, ''),
    ];

    const seen = new Set<string>();
    const variants: string[] = [];
    for (const candidate of candidates) {
        const key = normalizeMatchText(candidate);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        variants.push(candidate.trim());
    }

    return variants;
};

/** The title without its collaborator/edition annotations. */
export const coreTitle = (name: string): string => {
    const [full, ...rest] = titleVariants(name);
    return rest.find((variant) => variant.length < full.length) ?? full;
};

export type LyricHit = {
    artist: string;
    duration?: number;
    name: string;
};

// `RE:I AM / with TSUKEMEN` names a collaborator in the title, not the artist.
const COLLABORATOR = /\s*(?:\/|／)\s*(?:with|feat\.?|ft\.?)\s+([^/／]+)$/gi;

const collaboratorNames = (name: string): string[] =>
    [...name.normalize('NFKC').matchAll(COLLABORATOR)]
        .flatMap((match) => match[1].split(/\s*(?:,|&|、|・|\band\b)\s*/i))
        .map(normalizeMatchText)
        .filter(Boolean);

/**
 * Distance of a candidate whose title matches exactly but whose artist cannot be
 * compared: the same performer is written `森口博子` here and `Hiroko Moriguchi`
 * there, with no character in common. Still eligible, always behind a full match.
 */
const CORROBORATED_DISTANCE = 0.3;

/** Feishin's `LyricSource` values; anything else sorts last. */
const SOURCE_PRIORITY: Partial<Record<string, number>> = {
    Genius: 3,
    'lrclib.net': 1,
    NetEase: 0,
    SimpMusic: 2,
};

export type RankedCandidate = {
    isSync?: boolean | null;
    lyricsQuality?: number;
    /** The candidate's length matches the song being played. */
    recordingMatch?: boolean;
    score?: number;
    source: string;
};

/**
 * Order candidates the way the app shows them.
 *
 * Eligible first, then the best body, then the best metadata, then the source
 * most likely to carry a translation, then whether it is timed at all.
 */
export const compareCandidates = <T extends RankedCandidate>(a: T, b: T): number => {
    const eligible = (item: T) => ((item.score ?? 1) <= LYRIC_MATCH_THRESHOLD ? 1 : 0);

    return (
        eligible(b) - eligible(a) ||
        // A translation is worth less than the right recording: timestamps taken
        // from a different edit can never line up with the file being played.
        Number(b.recordingMatch === true) - Number(a.recordingMatch === true) ||
        (b.lyricsQuality ?? -1) - (a.lyricsQuality ?? -1) ||
        (a.score ?? 1) - (b.score ?? 1) ||
        (SOURCE_PRIORITY[a.source] ?? Number.MAX_SAFE_INTEGER) -
            (SOURCE_PRIORITY[b.source] ?? Number.MAX_SAFE_INTEGER) ||
        Number(b.isSync === true) - Number(a.isSync === true)
    );
};

export type LyricQuery = {
    artist?: string;
    duration?: number;
    name?: string;
};

/**
 * Distance between a query and a candidate.
 *
 * The worst of the title, artist and version/duration checks decides, so a
 * perfect title cannot carry an unrelated artist, and a remix is never mistaken
 * for the studio take just because the words line up.
 */
export const candidateScore = (query: LyricQuery, hit: LyricHit): number => {
    const titleVariantsQuery = query.name ? titleVariants(query.name).map(normalizeMatchText) : [];
    const titleVariantsHit = titleVariants(hit.name).map(normalizeMatchText);
    const titleDistance = titleVariantsQuery.length
        ? bestDistance(titleVariantsQuery, titleVariantsHit)
        : 0;

    const artistDistance = query.artist
        ? bestDistance(artistAliases(query.artist), artistAliases(hit.artist))
        : 0;

    // A cover or a romanised artist name is the same song, not a wrong one:
    // `RE:I AM` by Aimer is the lyric behind 森口博子's version. When the title
    // is exact and the two artist names are written in different scripts, the
    // artist check cannot be answered, so the candidate stays in play instead of
    // being rejected outright. Corroboration (the title's collaborator appears on
    // the candidate, or the lengths agree) ranks it one step higher.
    const unverifiableArtist =
        titleDistance === 0 &&
        Boolean(query.artist) &&
        hasCjk(query.artist ?? '') !== hasCjk(hit.artist);
    const collaborator = collaboratorNames(query.name ?? '');
    const corroborated =
        unverifiableArtist &&
        (isSameRecording(query, hit) ||
            (collaborator.length > 0 &&
                collaborator.every((name) =>
                    normalizeMatchText(`${hit.artist} ${hit.name}`).includes(name),
                )));

    const effectiveArtistDistance = corroborated
        ? CORROBORATED_DISTANCE
        : unverifiableArtist
          ? Math.min(artistDistance, UNVERIFIABLE_ARTIST_SCORE)
          : artistDistance;

    const wrongVersion = Boolean(query.name && lyricVersion(query.name) !== lyricVersion(hit.name));
    const wrongDuration = Boolean(
        query.duration &&
        hit.duration &&
        Math.abs(query.duration - hit.duration) > Math.max(12, query.duration * 0.1),
    );

    return Math.max(titleDistance, effectiveArtistDistance, wrongVersion || wrongDuration ? 1 : 0);
};
