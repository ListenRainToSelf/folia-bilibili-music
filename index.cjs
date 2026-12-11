// bilibili-music/index.cjs
// Main-process backend of the Bilibili source mod for Folia (Folium 2).
//
// It talks to the public Bilibili web APIs through a persistent Electron session
// (so the sign-in cookies live in the mod's own partition), hands out audio
// streams for the host player, video streams for the muted MV background,
// subtitle files as lyrics, the signed-in account's favorite folders, and a
// small recommendation engine built from listening history and taste tags.
//
// Only public endpoints are used. This is a personal-use integration; Bilibili's
// terms of service and API changes are the user's responsibility.

'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const { Readable, PassThrough } = require('node:stream');

const MOD_ID = 'bilibili-music';
const SESSION_NAME = 'bilibili';
const VIDEO_ITEM_KIND = 'bilibili-video';
const API_BASE = 'https://api.bilibili.com';
const REFERER = 'https://www.bilibili.com/';
const BROWSER_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const REQUEST_TIMEOUT_MS = 20_000;
const LOGIN_TTL_MS = 5 * 60 * 1000;
const AUDIO_URL_TTL_MS = 8 * 60 * 1000;
const VIDEO_URL_TTL_MS = 6 * 60 * 1000;
const SONGS_PER_REQUEST = 50;

// Bilibili's WBI signing table (the well-known mixin-key reorder).
const WBI_MIXIN_TABLE = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19,
    29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
    22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

const MUSIC_HINTS = [
    '音乐', '歌曲', '翻唱', '演奏', '原创', '纯音乐', '伴奏', '电音', '说唱', '古风',
    '华语', '粤语', '日语', '钢琴', '吉他', '小提琴', '二胡', '合唱', '无损', '高音质',
    'hi-res', 'live', 'cover', 'vocaloid', '初音', '洛天依', '巡音', '镜音', 'mv', '音乐节',
];

const STORAGE = {
    history: 'history_v1',
    dislikes: 'dislikes_v1',
    daily: 'daily_v1',
    user: 'user_v1',
    titleComments: 'title_comments_v1',
    version: 'state_version',
};

let electronModule = null;
const electron = () => {
    if (!electronModule) electronModule = require('electron');
    return electronModule;
};

class BiliError extends Error {
    constructor(code, message, extra = {}) {
        super(message);
        this.name = 'BiliError';
        this.code = code;
        this.httpStatus = extra.httpStatus;
        this.biliCode = extra.biliCode;
    }
}

const now = () => Date.now();
const clamp = (value, min, max) => Math.min(max, Math.max(min, Number(value) || 0));
const textOf = (value, max = 512) => (typeof value === 'string' ? value.slice(0, max) : '');
const firstString = (...values) => {
    for (const value of values) {
        if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return '';
};

const lruSet = (map, key, value, limit = 300) => {
    if (map.has(key)) map.delete(key);
    map.set(key, { at: now(), value });
    while (map.size > limit) map.delete(map.keys().next().value);
};

const cacheGet = (map, key, ttlMs) => {
    const hit = map.get(key);
    if (!hit) return null;
    if (now() - hit.at > ttlMs) {
        map.delete(key);
        return null;
    }
    return hit.value;
};

const decodeEntities = (input) =>
    String(input || '')
        .replace(/<[^>]*>/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&#x27;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
        .replace(/\s+/g, ' ')
        .trim();

const normalizeHttps = (input) => {
    const value = typeof input === 'string' ? input.trim() : '';
    if (!value) return '';
    if (value.startsWith('//')) return `https:${value}`;
    if (value.startsWith('http://')) return `https://${value.slice(7)}`;
    return /^https?:\/\//i.test(value) ? value : '';
};

const parseDurationText = (input) => {
    if (typeof input === 'number' && Number.isFinite(input)) return Math.max(0, Math.round(input));
    const value = String(input || '').trim();
    if (!value) return 0;
    if (/^\d+$/.test(value)) return Number(value);
    const parts = value.split(':').map((part) => Number(part));
    if (parts.some((part) => !Number.isFinite(part))) return 0;
    if (parts.length === 3) return Math.max(0, Math.round(parts[0] * 3600 + parts[1] * 60 + parts[2]));
    if (parts.length === 2) return Math.max(0, Math.round(parts[0] * 60 + parts[1]));
    return Math.max(0, Math.round(parts[0] || 0));
};

const splitTags = (input) => {
    const values = [];
    const seen = new Set();
    const push = (raw) => {
        const value = String(raw || '').trim().slice(0, 24);
        if (!value || seen.has(value.toLowerCase())) return;
        seen.add(value.toLowerCase());
        values.push(value);
    };
    if (Array.isArray(input)) input.forEach(push);
    else String(input || '').split(/[,，;；、|\s]+/).forEach(push);
    return values.slice(0, 10);
};

const parseBvid = (input) => {
    const value = String(input || '').trim();
    if (/^BV[0-9A-Za-z]+$/.test(value)) return value;
    const direct = /(BV[0-9A-Za-z]{8,})/.exec(value);
    if (direct) return direct[1];
    const idMatch = /^bv:([^:]+)(?::.*)?$/i.exec(value);
    return idMatch ? idMatch[1] : '';
};

// ---- song title recognition -----------------------------------------
//
// A tiny linear text model that ships inside the mod. There is no model
// server and no bundled neural network: the "model" is a weighted feature
// list over candidate spans taken from the video title and description.
// The weights are set from common Bilibili music-title shapes
// ("【4K】歌手 - 歌名（官方MV）", "《歌名》官方MV", "歌名 / 歌手",
// "歌名：..." in the description) and are exercised by
// _ref/test-bilibili/title-model.cjs.
//
// It only changes the displayed song name. bvid, cid, audio, subtitles and
// favorites are untouched, and when the model is not confident the original
// video title is kept.

const TITLE_QUALITY_WORDS = [
    '4k', '8k', '1080p', '720p', '2160p', '60fps', 'hdr', 'hi-res', 'hires',
    '无损', '高音质', '高清', '超清', '蓝光', '画质', '修复',
];
// Tokens that describe a version or a format rather than a song. The Latin
// ones are kept separate and only count when they make up a whole candidate
// or sit in a bracketed tag, so a song called "Live Forever" is not
// penalized for containing "Live".
const TITLE_VERSION_WORDS = [
    '完整版', '加长版', '修复版', '重制版', '重制', '中字', '字幕', '双语', '中日双语',
    '动态歌词', '歌词版', '歌词', '纯音乐', '伴奏', '消音', '翻唱', '改编', '现场', '演唱会',
    '合集', '歌单', '循环', '串烧', '教程', '教学', '演奏', '翻弹', '钢琴', '吉他',
    '小提琴', '古筝', '二胡', '笛子', '架子鼓', '女声', '男声', '童声', '合唱', '和声',
    '清唱', '卡拉ok', '原创曲', '原创歌曲', '原创音乐', '原创', '官方', '官方版', '官方mv',
    '投稿', '初投稿', '搬运', '转载', '补档', '生贺曲', '生贺', '拜年纪', '拜年祭',
    '周年', '主题曲', '单品', 'pv付', '手书',
];
const TITLE_LATIN_TAGS = [
    'mv', 'pv', 'op', 'ed', 'tv size', 'tvsize', 'cover', 'remix', 'live', 'acapella',
    'acappella', 'instrumental', 'off vocal', 'offvocal', 'karaoke', 'medley', 'playlist',
    'official', 'audio', 'lyrics', 'hd', 'remaster', 'remastered', 'ver.', 'ver', 'version', 'sv',
];
const TITLE_META_WORDS = [
    '作词', '作曲', '编曲', '混音', '母带', '制作人', '制作', '策划', '曲绘', '映像',
    '出品', '版权', '原唱', '演唱', '歌手', '翻自', '本家',
];
const TITLE_ARTIST_TAGS = [
    'vocaloid', '初音', '初音未来', '初音ミク', 'ミク', '巡音', '镜音', '言和', '洛天依',
    '乐正绫', '星尘', '海伊', '赤羽', '诗岸', '苍穹', '歌爱雪', '可不', '花谱', '神椿',
    '重音テト', '重音', '虚拟歌手', 'オリジナル曲', 'オリジナル', '中文', '日语', '日文',
    '英语', '英文', '粤语', '国语', '华语', '韩语',
];
// A title naming one of these is not a single song, whatever else it says.
const TITLE_NON_MUSIC_WORDS = [
    '教程', '教学', '指法', '曲谱', '扒谱', '测评', '开箱', '盘点', '混剪', '直播',
    '录播', '回放', '访谈', '纪录片', '预告', '花絮', '广告', '鬼畜', '配音', '朗读',
    '有声书', '广播剧', '相声', '小品', '赛事', '解说', '复盘', '演唱会', '歌单',
    '合集', '串烧', '联唱', 'medley', 'playlist', 'vlog', 'amv', 'mad',
];

const TITLE_ALL_TAGS = [
    ...TITLE_QUALITY_WORDS,
    ...TITLE_VERSION_WORDS,
    ...TITLE_LATIN_TAGS,
    ...TITLE_META_WORDS,
    ...TITLE_ARTIST_TAGS,
].sort((left, right) => right.length - left.length);

// The linear model: a bias plus a handful of weights. `minScore` keeps
// uncertain guesses out, `minMargin` requires the winner to be clearly
// better than the runner-up.
const TITLE_MODEL = {
    bias: -2,
    minScore: 1.05,
    minMargin: 0.55,
    weights: {
        quoted: 2.6,
        bookQuote: 3.8,
        corner: 0.1,
        bracket: 0.05,
        separator: 1.2,
        firstPart: 0.4,
        lastPart: 0.15,
        descLabel: 2.6,
        descQuote: 1.8,
        commentLabel: 2.4,
        commentQuote: 1.8,
        tagGroupSong: 1.7,
        whole: 1.6,
        wholeSeparator: -1.8,
        markup: -1,
        artistGroup: 0.6,
        lengthGood: 1.1,
        lengthMedium: -0.6,
        lengthLong: -1.8,
        lengthTiny: -1.8,
        cjk: 0.7,
        latinTitle: 0.4,
        firstQuote: 0.6,
        emoji: -2.4,
        afterBar: -2.2,
        afterDash: -2.2,
        creditMatch: -1.6,
        tagWord: -1.3,
        exactTag: -3,
        quality: -2.2,
        meta: -1.8,
        version: -1.2,
        artistTag: -1.6,
        episode: -1.5,
        colon: -0.5,
        slash: -0.6,
        punctuation: -0.9,
        lyricQuote: -2.2,
        lyricSentence: -2.2,
        latinShort: -2.4,
        artistMatch: -2.2,
        artistSuffix: -1.4,
        personName: -0.9,
        digitHeavy: -0.8,
        collab: -0.8,
    },
};

const titleRegexCache = new Map();
const escapeTitleRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const titleWordMatch = (text, word) => {
    if (!word) return false;
    if (!/^[a-z0-9 .-]+$/i.test(word)) return text.includes(word);
    let pattern = titleRegexCache.get(word);
    if (!pattern) {
        pattern = new RegExp(`(^|[^a-z0-9])${escapeTitleRegex(word)}([^a-z0-9]|$)`, 'i');
        titleRegexCache.set(word, pattern);
    }
    return pattern.test(text);
};

const titleTagHits = (text) => {
    const lower = text.toLowerCase();
    const hits = { any: false, quality: false, version: false, meta: false, artist: false };
    for (const word of TITLE_QUALITY_WORDS) {
        if (!titleWordMatch(lower, word)) continue;
        hits.quality = true;
        hits.any = true;
    }
    for (const word of TITLE_VERSION_WORDS) {
        if (!titleWordMatch(lower, word)) continue;
        hits.version = true;
        hits.any = true;
    }
    for (const word of TITLE_META_WORDS) {
        if (!titleWordMatch(lower, word)) continue;
        hits.meta = true;
        hits.any = true;
    }
    for (const word of TITLE_ARTIST_TAGS) {
        if (!titleWordMatch(lower, word)) continue;
        hits.artist = true;
        hits.any = true;
    }
    return hits;
};

// True when the span is nothing but tags ("4K修复", "官方MV", "纯音乐").
// A year or count attached to a tag ("2021官方生贺曲", "2024拜年纪单品")
// is part of the tag, not the song; digits alone are not.
const titleIsOnlyTags = (text) => {
    let rest = String(text || '').toLowerCase();
    let hit = false;
    for (const word of TITLE_ALL_TAGS) {
        if (!titleWordMatch(rest, word)) continue;
        hit = true;
        rest = rest.replace(new RegExp(escapeTitleRegex(word), 'gi'), ' ');
    }
    if (hit) rest = rest.replace(/\d+/g, '');
    rest = rest.replace(/[\s\-_/·:：,，.。!！?？+&×|｜[\]()（）《》「」『』"'“”…]+/g, '');
    return rest.length === 0;
};

const titleGroupIsTag = (content) => {
    const value = String(content || '').trim();
    if (!value) return true;
    if (value.length > 40) return false;
    if (titleIsOnlyTags(value)) return true;
    // "(Cover 某某)", "(feat. 某某)", "(Live ver.)" and friends are version
    // descriptors even though the name inside them is not a tag.
    if (/^(?:cover|翻唱|feat\.?|ft\.?|live|remix|prod\.?|official|mv|pv|伴奏|纯音乐|钢琴版|吉他版|合唱|女声|男声|童声)/i.test(value)) {
        return true;
    }
    // "【初投稿/食己】", "【洛天依原创｜夏天偶尔被想起】": a tag list plus
    // a short producer name. The first segment carries the descriptors, so
    // this bracket is a label group rather than part of the song name.
    const segments = value.split(/[｜|/／、]/).map((part) => part.trim()).filter(Boolean);
    if (segments.length >= 2 && titleIsOnlyTags(segments[0])
        && segments.slice(1).every((part) => part.length <= 8)) {
        return true;
    }
    if (/^\d+$/.test(value)) return true;
    return false;
};

// "晴天（周杰伦）", "打上花火（DAOKO）": a trailing parenthetical that looks
// like a person/band rather than a version. Returns the prefix and the inner
// name, or null. The inner name is still offered as a candidate, so a
// description that names the singer lets the model pick the other side.
const TITLE_ARTIST_GROUP_STOP = new Set([
    '副歌', '前奏', '间奏', '尾奏', '主歌', '高潮', '片段', '纯音乐', '伴奏', '女声',
    '男声', '童声', '合唱', '和声', '现场', '翻唱', '原唱', '完整版', '加长版', '高清',
    '无损', 'mv', 'pv', 'live', 'cover', 'official', 'audio', 'video',
]);

// A small surname table, used only to break the "A - B" tie towards the song:
// in "周杰伦 - 晴天" the left side is a person, in "晴天 - 周杰伦" the right
// side is. It is deliberately short and covers common singer names; when both
// sides look like names the model keeps the original title instead of guessing.
const TITLE_SURNAMES = new Set(
    '赵钱孙李周吴郑王冯陈蒋沈韩杨朱秦许何吕张孔曹严魏陶谢邹章潘邓薛罗唐宋马袁彭鲁韦蔡田钟徐邱骆胡凌霍丁崔龚程陆刘黎谭林毛汪'
        .split(''),
);
const stripTrailingArtistGroup = (text) => {
    const match = /\s*[（(【\[]([^）)】\]]{1,32})[）)】\]]$/.exec(String(text || '').trim());
    if (!match) return null;
    const inner = match[1].trim();
    if (!/^[\u3400-\u9fffA-Za-z][\u3400-\u9fffA-Za-z0-9·.\s]{0,30}$/.test(inner)) return null;
    if (TITLE_ARTIST_GROUP_STOP.has(inner.toLowerCase())) return null;
    if (titleTagHits(inner).any) return null;
    const prefix = text.slice(0, match.index).trim();
    if (prefix.length < 2) return null;
    return { text: prefix, inner };
};

const stripTitleTagGroups = (text) => {
    let value = String(text || '').trim();
    for (let guard = 0; guard < 4; guard += 1) {
        const before = value;
        let match = /^[【[（(]([^】\]）)]{1,60})[】\]）)]\s*/.exec(value);
        if (match && titleGroupIsTag(match[1])) {
            value = value.slice(match[0].length).trim();
            continue;
        }
        match = /\s*[【[（(]([^】\]）)]{1,60})[】\]）)]$/.exec(value);
        if (match && titleGroupIsTag(match[1]) && value.slice(0, match.index).trim().length >= 2) {
            value = value.slice(0, match.index).trim();
            continue;
        }
        if (value === before) break;
    }
    return value;
};

const stripTrailingTitleTags = (text) => {
    let value = String(text || '').trim();
    for (let guard = 0; guard < 8; guard += 1) {
        const before = value;
        for (const word of TITLE_ALL_TAGS) {
            const attached = /[\u3400-\u9fff]/.test(word) && value.endsWith(word);
            const pattern = new RegExp(`(^|[\\s\\-_/·]|[\\u3400-\\u9fff])(?:${escapeTitleRegex(word)})$`, 'i');
            if (!attached && !pattern.test(value)) continue;
            const next = value.slice(0, value.length - word.length).trim();
            if (next.length >= 2) value = next;
            break;
        }
        value = value.replace(/[\s\-_/·|｜:：]+$/, '').trim();
        if (value === before) break;
    }
    return value;
};

// "洛天依原创 文学少女的忧郁", "翻唱 起风了": a leading chain of Chinese
// tag words followed by a separator is a label prefix, not the song name.
const stripLeadingTitleTags = (text) => {
    const value = String(text || '').trim();
    let end = 0;
    let count = 0;
    for (let guard = 0; guard < 4; guard += 1) {
        const word = TITLE_ALL_TAGS.find((tag) => /[\u3400-\u9fff]/.test(tag) && value.startsWith(tag, end));
        if (!word) break;
        end += word.length;
        count += 1;
    }
    if (!count) return null;
    const separator = /^[\s\-_/·:：|｜、,，]+/.exec(value.slice(end));
    if (!separator && count < 2) return null;
    const rest = value.slice(end + (separator ? separator[0].length : 0)).trim();
    return rest.length >= 2 ? rest : null;
};

const cleanTitleCandidate = (input) => {
    let value = decodeEntities(String(input || '')).replace(/[\u200b-\u200d\ufeff]/g, ' ').trim();
    const wrapped = /^[《〈「『“"]([^》〉」』”"]{1,60})[》〉」』”"]$/.exec(value);
    if (wrapped) value = wrapped[1].trim();
    value = value.replace(/^[\s\-–—|｜/、,，.。!！?？:：;；~～"'“”‘’]+/, '');
    value = stripTitleTagGroups(value);
    value = stripTrailingTitleTags(value);
    value = value.replace(/^[\s\-–—|｜/、,，.。!！?？:：;；~～"'“”‘’]+/, '');
    value = value.replace(/\s+/g, ' ').trim();
    if (!value || titleIsOnlyTags(value)) return '';
    return value;
};

const addTitleCandidate = (list, text, source, extra = {}) => {
    const cleaned = cleanTitleCandidate(text);
    if (!cleaned) return;
    list.push({ text: cleaned, source, ...extra });
};

const splitTitleParts = (text) => {
    const sentinel = '\u0001';
    let value = String(text || '');
    // "歌名——一句副标题/感想": everything after the double dash is a note,
    // not another half of the song name.
    const doubleDash = /——|--/.exec(value);
    if (doubleDash) value = value.slice(0, doubleDash.index);
    value = value
        .replace(/\s+[|｜]\s*/g, sentinel)
        .replace(/\s+[/／]\s+/g, sentinel)
        .replace(/\s+[-–—]\s+/g, sentinel)
        .replace(/([\u3400-\u9fff])[-–—](?=[\u3400-\u9fff])/g, `$1${sentinel}`);
    return value.split(sentinel).map((part) => part.trim()).filter(Boolean);
};

const titleCandidates = (title, description, uploader, authorComment = '') => {
    const candidates = [];
    const rawTitle = String(title || '');
    const strippedTitle = stripTitleTagGroups(rawTitle);

    const quotePatterns = [
        [/《([^》]{1,60})》/g, 'bookQuote'],
        [/〈([^〉]{1,60})〉/g, 'bookQuote'],
        [/「([^」]{1,60})」/g, 'quote'],
        [/『([^』]{1,60})』/g, 'quote'],
        [/“([^”]{1,60})”/g, 'quote'],
        [/"([^"]{1,60})"/g, 'quote'],
        [/【([^】]{1,60})】/g, 'corner'],
        [/\[([^\]]{1,60})\]/g, 'bracket'],
        [/（([^）]{1,60})）/g, 'bracket'],
        [/\(([^)]{1,60})\)/g, 'bracket'],
    ];
    for (const [pattern, source] of quotePatterns) {
        pattern.lastIndex = 0;
        let match;
        while ((match = pattern.exec(rawTitle)) !== null) {
            // A quote directly after a bar or a dash ("歌名 | “……”",
            // "歌名——“……”") is usually a lyric or a subtitle. A name between
            // the bar and the quote ("主题曲｜歌手《歌名》") marks the quote as
            // the song instead.
            const before = rawTitle.slice(0, match.index);
            const barPos = Math.max(before.lastIndexOf('|'), before.lastIndexOf('｜'));
            const afterBar = barPos >= 0
                && /^[\s,，.。!！?？;；:：、~～"'“”‘’\-–—]*$/.test(rawTitle.slice(barPos + 1, match.index));
            const dashPos = Math.max(before.lastIndexOf('——'), before.lastIndexOf('--'));
            const afterDash = dashPos >= 0
                && /^[\s,，.。!！?？;；:：、~～"'“”‘’\-–—]*$/.test(rawTitle.slice(dashPos + 2, match.index));
            const isQuote = source === 'quote' || source === 'bookQuote';
            addTitleCandidate(candidates, match[1], source, isQuote
                ? { position: match.index, afterBar, afterDash }
                : {});
            if (candidates.length > 24) break;
        }
    }
    // When a title quotes more than one name, the leftmost quote is usually
    // the song and the later ones are references ("《song》(original by …)").
    const quotes = candidates.filter((candidate) => (candidate.source === 'quote' || candidate.source === 'bookQuote')
        && Number.isFinite(candidate.position));
    if (quotes.length > 0) {
        const first = quotes.reduce((left, right) => (left.position <= right.position ? left : right));
        first.firstQuote = true;
    }

    // "“歌词”【洛天依原创｜夏天偶尔被想起】": inside a trailing label
    // group the part after the bar is the song, the prefix is the label.
    const trailingGroup = /\s*[【\[]([^】\]]{1,60})[】\]]\s*$/.exec(rawTitle);
    if (trailingGroup) {
        const groupParts = trailingGroup[1].split(/[｜|]/).map((part) => part.trim()).filter(Boolean);
        if (groupParts.length >= 2 && titleIsOnlyTags(groupParts[0])) {
            addTitleCandidate(candidates, groupParts.slice(1).join(' '), 'tagGroupSong');
        }
    }

    // A quoted span after a bar is usually a lyric ("歌名 | “……”"), not the
    // second half of the name; ignore it when splitting the title into parts.
    const barIndex = strippedTitle.search(/[|｜]/);
    const partsTitle = barIndex >= 0
        ? strippedTitle.slice(0, barIndex)
            + strippedTitle.slice(barIndex).replace(/[“"「『][^”"」』]{0,60}[”"」』]/g, ' ')
        : strippedTitle;
    const parts = splitTitleParts(partsTitle);
    if (parts.length > 1) {
        parts.forEach((part, index) => {
            addTitleCandidate(candidates, part, 'separator', {
                partIndex: index,
                partCount: parts.length,
            });
        });
    } else if (parts.length === 1 && barIndex >= 0 && parts[0] !== strippedTitle) {
        // "歌名 | “歌词”": the bar and the quote were removed, the remaining
        // head is still a useful candidate.
        addTitleCandidate(candidates, parts[0], 'separator', { partIndex: 0, partCount: 1 });
    }
    addTitleCandidate(candidates, strippedTitle, 'whole', {
        hasSeparator: parts.length > 1,
    });
    const leadingStripped = stripLeadingTitleTags(strippedTitle);
    if (leadingStripped) addTitleCandidate(candidates, leadingStripped, 'whole');
    const noteDash = /——|--/.exec(strippedTitle);
    if (noteDash) {
        addTitleCandidate(candidates, strippedTitle.slice(0, noteDash.index), 'whole');
    }
    const artistGroup = stripTrailingArtistGroup(strippedTitle);
    if (artistGroup) {
        addTitleCandidate(candidates, artistGroup.text, 'whole', { artistGroup: true });
        addTitleCandidate(candidates, artistGroup.inner, 'bracket');
    }
    // "【很长的一句歌词】歌手 - 歌名": a lead-in bracket that is not a tag
    // and not a short song name is usually a quote/lyric, not the label.
    const leadGroup = /^[【[（(]([^】\]）)]{6,60})[】\]）)]\s*/.exec(strippedTitle);
    if (leadGroup && !titleGroupIsTag(leadGroup[1])) {
        const restParts = splitTitleParts(strippedTitle.slice(leadGroup[0].length));
        if (restParts.length > 1) {
            restParts.forEach((part, index) => {
                addTitleCandidate(candidates, part, 'separator', {
                    partIndex: index,
                    partCount: restParts.length,
                });
            });
        } else if (restParts.length === 1) {
            addTitleCandidate(candidates, restParts[0], 'whole');
        }
    }

    const desc = String(description || '');
    const label = /(?:^|[\n\r✦★☆•·※◆◇■□▶►➤])\s*(?:歌曲名称|歌曲名?|歌名|曲目名称|曲目|曲名|音乐名|作品名称|作品名)\s*[:：]\s*([^\n\r✦★☆※◆◇■□▶►➤]{1,120})/i.exec(desc);
    if (label) {
        const value = label[1].split(/(?:[,，;；]\s*)?(?:演唱|歌手|原唱|作词|作曲|编曲|混音)\s*[:：]/i)[0];
        addTitleCandidate(candidates, value, 'descLabel');
    }
    const descQuotes = /《([^》]{1,60})》|「([^」]{1,60})」/.exec(desc);
    if (descQuotes) {
        addTitleCandidate(candidates, descQuotes[1] || descQuotes[2], 'descQuote');
    }

    // The uploader's own pinned/first comment often carries the song name
    // when the title is only a lyric line or a slogan ("歌名《…》"). Only the
    // uploader's comment is passed in here, never other users' replies.
    const comment = String(authorComment || '').trim();
    if (comment) {
        const commentLabel = /(?:^|[\n\r✦★☆•·※◆◇■□▶►➤])\s*(?:歌曲名称|歌曲名?|歌名|曲目名称|曲目|曲名|音乐名|作品名称|作品名)\s*(?:[:：]\s*|(?=[《〈「『“"]))\s*[《〈「『“"]?\s*([^》〉」』”"\n\r✦★☆※◆◇■□▶►➤]{1,60})/i.exec(comment);
        if (commentLabel) {
            const value = commentLabel[1].split(/(?:[,，;；]\s*)?(?:演唱|歌手|原唱|作词|作曲|编曲|混音|风格|曲风)\s*[:：]/i)[0];
            addTitleCandidate(candidates, value, 'commentLabel');
        }
        const commentQuote = /《([^》]{1,60})》|〈([^〉]{1,60})〉|「([^」]{1,60})」|『([^』]{1,60})』|“([^”]{1,60})”/.exec(comment);
        if (commentQuote) {
            addTitleCandidate(
                candidates,
                commentQuote[1] || commentQuote[2] || commentQuote[3] || commentQuote[4] || commentQuote[5],
                'commentQuote',
            );
        }
    }
    const descArtist = /(?:^|[\n\r])\s*(?:演唱|歌手|原唱|cover\s*by|翻唱)\s*[:：]\s*([^\n\r，,;；]{1,40})/i.exec(desc);
    const artists = [String(uploader || ''), descArtist ? descArtist[1] : '']
        .map((value) => value.trim())
        .filter(Boolean);

    // Credits in the description ("作词・作曲：黒うさP", "演唱：初音ミク"):
    // a candidate that is also a credited name is usually the artist/producer,
    // not the song. Only people roles are collected; "原曲：…" names a song.
    const credits = [];
    // Stop at the next credit label or sentence end: descriptions often put
    // every credit on one line, and a greedy grab would swallow the synopsis
    // (which may start with the song name) into the "composer" field.
    const creditPattern = /(?:作词|作曲|编曲|混音|母带|制作人|曲绘|映像|吉他|贝斯|和声|演唱|歌手|原唱|翻唱|vocal|mix|arrange|lyrics|music)\s*[:：]\s*([^\n\r]{1,80}?)(?=\s*(?:作词|作曲|编曲|混音|母带|制作人|曲绘|映像|吉他|贝斯|和声|演唱|歌手|原唱|翻唱|vocal|mix|arrange|lyrics|music)\s*[:：]|[。；;\n\r]|$)/gi;
    let creditMatch;
    while ((creditMatch = creditPattern.exec(desc)) !== null) {
        const value = creditMatch[1].replace(/[（(][^）)]*[）)]/g, ' ').trim();
        if (!value) continue;
        credits.push(value);
        for (const part of value.split(/[、,，/&×·]|\s+/)) {
            if (part.length >= 2) credits.push(part);
        }
    }

    return { candidates, artists, credits, partsCount: parts.length };
};

const scoreTitleCandidate = (candidate, context) => {
    const { text, source } = candidate;
    const weights = TITLE_MODEL.weights;
    const lower = text.toLowerCase();
    let score = TITLE_MODEL.bias;

    if (source === 'quote' || source === 'bookQuote' || source === 'descQuote' || source === 'commentQuote') {
        score += source === 'quote' ? weights.quoted
            : source === 'bookQuote' ? weights.bookQuote
                : source === 'descQuote' ? weights.descQuote : weights.commentQuote;
        if (candidate.firstQuote) score += weights.firstQuote;
        if (candidate.afterBar) score += weights.afterBar;
        if (candidate.afterDash) score += weights.afterDash;
    } else if (source === 'commentLabel') score += weights.commentLabel;
    else if (source === 'corner') score += weights.corner;
    else if (source === 'bracket') score += weights.bracket;
    else if (source === 'tagGroupSong') score += weights.tagGroupSong;
    else if (source === 'separator') {
        score += weights.separator;
        if (candidate.partIndex === 0) score += weights.firstPart;
        if (candidate.partIndex === candidate.partCount - 1) score += weights.lastPart;
    } else if (source === 'descLabel') score += weights.descLabel;
    else if (source === 'whole') {
        score += weights.whole;
        if (candidate.hasSeparator) score += weights.wholeSeparator;
        if (candidate.artistGroup) score += weights.artistGroup;
    }
    // A long sentence with a comma or full stop is usually a lyric line or
    // a video slogan, not a song name. Explicit description labels are exempt.
    if (source !== 'descLabel' && source !== 'commentLabel'
        && text.length >= 12 && /[，,。；;]/.test(text)) {
        score += source === 'quote' || source === 'bookQuote' || source === 'descQuote' || source === 'commentQuote'
            ? weights.lyricQuote
            : weights.lyricSentence;
    }
    if (/[《》【】「」『』“”()（）——]/.test(text)) score += weights.markup;

    if (text.length >= 2 && text.length <= 28) score += weights.lengthGood;
    else if (text.length > 45) score += weights.lengthLong;
    else if (text.length > 28) score += weights.lengthMedium;
    else score += weights.lengthTiny;

    if (/[\u3040-\u30ff\u3400-\u9fff]/.test(text)) score += weights.cjk;
    if (/[a-z]/i.test(text) && text.length >= 3) score += weights.latinTitle;
    if (/[\u{1F300}-\u{1FAFF}\u2600-\u27BF\u26A1]/u.test(text)) score += weights.emoji;

    const tags = titleTagHits(text);
    if (tags.any) score += weights.tagWord;
    if (tags.quality) score += weights.quality;
    if (tags.meta) score += weights.meta;
    if (tags.version) score += weights.version;
    if (tags.artist) score += weights.artistTag;
    if (titleIsOnlyTags(text)) score += weights.exactTag;

    if (/第\s*\d+\s*[集话期季]|(?:^|[^a-z])(?:ep|p)\s*\d+/i.test(text)) score += weights.episode;
    if (/[:：]/.test(text)) score += weights.colon;
    if (/[/／|｜]/.test(text)) score += weights.slash;
    if (/[。！？!?；;]/.test(text)) score += weights.punctuation;
    if (/^[a-z0-9]{1,4}$/i.test(text)) score += weights.latinShort;
    if (/×/.test(text)) score += weights.collab;
    if ((text.match(/\d/g) || []).length >= 4) score += weights.digitHeavy;
    const candidateKey = titleKey(text);
    if (context.artists && context.artists.some((value) => titleKey(value) === candidateKey)) {
        score += weights.artistMatch;
    } else if (candidateKey.length >= 3 && context.artists
        && context.artists.some((value) => titleKey(value).endsWith(candidateKey))) {
        // "奇怪雷子QGRay" - QGRay is the artist half of the uploader name.
        score += weights.artistSuffix;
    }
    if (context.partsCount === 2 && source === 'separator'
        && /^[\u3400-\u9fff]{2,4}$/.test(text) && TITLE_SURNAMES.has(text[0])) {
        score += weights.personName;
    }
    if (context.credits && candidateKey.length >= 2 && context.credits.some((value) => {
        const creditKey = titleKey(value);
        return creditKey && (creditKey === candidateKey
            || creditKey.startsWith(candidateKey)
            || candidateKey.startsWith(creditKey));
    })) {
        score += weights.creditMatch;
    }

    return score;
};

const titleKey = (text) => String(text || '')
    .toLowerCase()
    .replace(/[\s\-_/·:：,，.。!！?？+&×|｜[\]()（）《》「」『』"'“”]+/g, '');

const titleIsNonMusic = (title) => {
    const rawTitle = String(title || '').trim();
    if (!rawTitle) return true;
    const lowerTitle = rawTitle.toLowerCase();
    if (TITLE_NON_MUSIC_WORDS.some((word) => titleWordMatch(lowerTitle, word))) return true;
    return /\d+\s*首/.test(rawTitle);
};

const recognizeSongTitle = (title, description = '', options = {}) => {
    const rawTitle = String(title || '').trim();
    if (!rawTitle) return null;
    if (titleIsNonMusic(rawTitle)) return null;

    const { candidates, artists, credits, partsCount } = titleCandidates(
        rawTitle,
        description,
        options.artist,
        options.authorComment,
    );
    if (candidates.length === 0) return null;

    const bestByKey = new Map();
    for (const candidate of candidates) {
        const score = scoreTitleCandidate(candidate, { artists, credits, partsCount });
        const key = titleKey(candidate.text);
        if (!key) continue;
        const previous = bestByKey.get(key);
        if (!previous || score > previous.score) bestByKey.set(key, { ...candidate, score });
    }
    const ranked = [...bestByKey.values()].sort((left, right) => right.score - left.score);
    const best = ranked[0];
    if (!best || best.score < TITLE_MODEL.minScore) return null;
    const runnerUp = ranked[1];
    if (runnerUp && best.score - runnerUp.score + 1e-9 < TITLE_MODEL.minMargin) return null;
    if (best.text === rawTitle) return null;

    return {
        title: best.text,
        confidence: Number((1 / (1 + Math.exp(-best.score))).toFixed(3)),
        source: best.source,
    };
};

const localDateKey = () => {
    const date = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

const mapBiliCode = (code, message) => {
    const value = Number(code);
    if (value === -101) return 'auth-required';
    if (value === -403) return 'not-playable';
    if (value === -404) return 'not-public';
    if (value === -412 || value === -352 || value === -351) return 'network';
    if (value === 87008 || value === -10403) return 'region-restricted';
    if (value === -400) return 'invalid-response';
    return 'unavailable';
};

const errorFromBody = (body, fallback = 'Bilibili request failed') => {
    const code = body && typeof body.code === 'number' ? body.code : null;
    const message = textOf(body && (body.message || body.msg), 240) || fallback;
    return new BiliError(mapBiliCode(code), message, { biliCode: code });
};

const toEnvelope = (data) => ({ ok: true, data });
const toFailure = (error) => {
    const code = error && typeof error.code === 'string' ? error.code : 'unavailable';
    return {
        ok: false,
        code,
        message: textOf(error && error.message, 500) || 'Bilibili request failed',
        ...(error && Number.isFinite(error.httpStatus) ? { httpStatus: error.httpStatus } : {}),
    };
};

module.exports = function activate(api) {
    // ---- services -------------------------------------------------------

    const session = api.net.session(SESSION_NAME);
    const mediaRule = api.media.allow({
        hosts: [
            '*.bilivideo.com',
            '*.bilivideo.cn',
            '*.mcdn.bilivideo.com',
            '*.mcdn.bilivideo.cn',
            '*.hdslb.com',
            '*.bilibili.com',
            '*.akamaized.net',
            '*.mountaintoys.cn',
            '*.szbdyd.com',
            '*.biliapi.net',
            '*.bilivideo.net',
        ],
        ttlMs: 2 * 60 * 60 * 1000,
        followRedirects: true,
        resourceTypes: ['media', 'xhr', 'image'],
    });

    // Bilibili's progressive video CDN checks the Referer header, which a
    // <video> element in the app cannot send. Stream the MV through the host
    // with the right Referer; Range is forwarded so seeking still works.
    const isAllowedMediaHost = (target) => {
        try {
            const host = new URL(target).hostname.toLowerCase();
            return (
                host === 'bilivideo.com' || host.endsWith('.bilivideo.com') ||
                host === 'bilivideo.cn' || host.endsWith('.bilivideo.cn') ||
                host === 'bilivideo.net' || host.endsWith('.bilivideo.net') ||
                host === 'hdslb.com' || host.endsWith('.hdslb.com') ||
                host === 'akamaized.net' || host.endsWith('.akamaized.net') ||
                host === 'mountaintoys.cn' || host.endsWith('.mountaintoys.cn') ||
                host === 'szbdyd.com' || host.endsWith('.szbdyd.com') ||
                host === 'biliapi.net' || host.endsWith('.biliapi.net')
            );
        } catch {
            return false;
        }
    };

    // Bilibili's media CDNs check the Referer header (partner audio edges and
    // progressive video do). A media element cannot send one, and the custom
    // `folia-mod://` scheme is not promised to the host's audio engine either,
    // so the mod runs a small loopback HTTP proxy: Range is forwarded, the
    // Referer is added, and every response gets permissive CORS headers for the
    // host's Web Audio graph. It binds 127.0.0.1 on a random port with a random
    // token, and stops with the mod.
    const proxyToken = crypto.randomBytes(24).toString('hex');
    let proxyPort = 0;
    let proxyError = null;
    let proxyResolve = null;
    const proxyStarted = new Promise((resolve) => {
        proxyResolve = resolve;
    });

    const proxyServer = http.createServer((request, response) => {
        handleProxyRequest(request, response).catch(() => {
            try {
                response.destroy();
            } catch {
                // ignore
            }
        });
    });
    proxyServer.on('error', (error) => {
        proxyError = error;
        api.log.warn(`[Bilibili] local media proxy could not start: ${error.message}`);
        if (proxyResolve) proxyResolve();
    });
    try {
        proxyServer.listen(0, '127.0.0.1', () => {
            try {
                proxyPort = proxyServer.address().port;
            } catch {
                proxyPort = 0;
            }
            if (proxyResolve) proxyResolve();
        });
    } catch (error) {
        proxyError = error;
        api.log.warn(`[Bilibili] local media proxy could not start: ${error.message}`);
        if (proxyResolve) proxyResolve();
    }

    const openUpstreamRequest = (target, range) => new Promise((resolve, reject) => {
        let request;
        try {
            request = session.request({ url: target, method: 'GET', redirect: 'follow' });
        } catch (error) {
            reject(error);
            return;
        }
        let settled = false;
        const fail = (error) => {
            if (settled) return;
            settled = true;
            try {
                request.abort();
            } catch {
                // ignore
            }
            reject(error);
        };
        request.on('error', fail);
        request.on('aborted', () => fail(new Error('upstream aborted')));
        request.on('response', (upstream) => {
            if (settled) return;
            settled = true;
            const stream = new PassThrough();
            // A stream that is aborted before the handler takes it (a non-ok
            // response, a HEAD request) must not raise an unhandled 'error'.
            stream.on('error', () => undefined);
            try {
                if (typeof upstream.pipe === 'function') {
                    upstream.pipe(stream);
                } else {
                    upstream.on('data', (chunk) => {
                        if (!stream.write(Buffer.from(chunk)) && typeof upstream.pause === 'function') upstream.pause();
                    });
                    stream.on('drain', () => {
                        if (typeof upstream.resume === 'function') upstream.resume();
                    });
                    upstream.on('end', () => stream.end());
                    upstream.on('error', (error) => stream.destroy(error));
                    upstream.on('aborted', () => stream.destroy(new Error('upstream aborted')));
                }
            } catch (error) {
                stream.destroy(error);
            }
            resolve({ request, upstream, stream });
        });
        try {
            request.setHeader('User-Agent', BROWSER_UA);
            request.setHeader('Referer', REFERER);
            request.setHeader('Accept', '*/*');
            if (range) request.setHeader('Range', range);
        } catch (error) {
            fail(error);
            return;
        }
        request.end();
    });

    const upstreamHeader = (headers, name) => {
        const value = headers ? headers[name] || headers[name.toLowerCase()] : undefined;
        return Array.isArray(value) ? value[0] : value;
    };

    const upstreamTargets = (primary, backups) => {
        const targets = [];
        const push = (value) => {
            const url = normalizeHttps(value);
            if (url && isAllowedMediaHost(url) && !targets.includes(url)) targets.push(url);
        };
        push(primary);
        if (Array.isArray(backups)) backups.slice(0, 4).forEach(push);
        return targets;
    };

    async function handleProxyRequest(request, response) {
        response.setHeader('access-control-allow-origin', '*');
        response.setHeader('cross-origin-resource-policy', 'cross-origin');
        response.setHeader('access-control-allow-headers', 'range, content-type');
        response.setHeader('access-control-allow-methods', 'GET, HEAD, OPTIONS');
        if (request.method === 'OPTIONS') {
            response.statusCode = 204;
            response.end();
            return;
        }
        let url;
        try {
            url = new URL(request.url, 'http://127.0.0.1');
        } catch {
            response.statusCode = 400;
            response.end('bad request');
            return;
        }
        if (url.searchParams.get('token') !== proxyToken) {
            response.statusCode = 403;
            response.end('forbidden');
            return;
        }
        const name = url.pathname.replace(/^\/+/, '');
        if (name !== 'audio' && name !== 'mv') {
            response.statusCode = 404;
            response.end('not found');
            return;
        }
        const primary = url.searchParams.get('src');
        let backups = [];
        try {
            const parsed = JSON.parse(url.searchParams.get('alts') || '[]');
            if (Array.isArray(parsed)) backups = parsed;
        } catch {
            backups = [];
        }
        const targets = upstreamTargets(primary, backups);
        if (targets.length === 0) {
            response.statusCode = 400;
            response.end('no target');
            return;
        }
        const range = request.headers.range;
        let opened = null;
        let lastStatus = 502;
        for (const target of targets) {
            if (typeof session.request === 'function') {
                try {
                    const answer = await openUpstreamRequest(target, range);
                    const status = Number(answer.upstream.statusCode) || 0;
                    if (status === 200 || status === 206) {
                        opened = { kind: 'request', ...answer };
                        break;
                    }
                    lastStatus = status || lastStatus;
                    try {
                        answer.request.abort();
                    } catch {
                        // ignore
                    }
                } catch {
                    lastStatus = 502;
                }
            } else {
                const headers = {
                    'user-agent': BROWSER_UA,
                    referer: REFERER,
                    accept: '*/*',
                };
                if (range) headers.range = range;
                try {
                    const answer = await fetchWithTimeout(target, { method: 'GET', headers });
                    if (answer.ok || answer.status === 206) {
                        opened = { kind: 'fetch', upstream: answer };
                        break;
                    }
                    lastStatus = answer.status || lastStatus;
                } catch {
                    lastStatus = 502;
                }
            }
        }
        if (!opened) {
            response.statusCode = lastStatus;
            response.end('upstream refused');
            return;
        }

        if (opened.kind === 'request') {
            const upstream = opened.upstream;
            response.statusCode = Number(upstream.statusCode) || 502;
            for (const header of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'cache-control']) {
                const value = upstreamHeader(upstream.headers, header);
                if (value) response.setHeader(header, value);
            }
            if (!upstreamHeader(upstream.headers, 'accept-ranges') && !upstreamHeader(upstream.headers, 'content-range')) {
                response.setHeader('accept-ranges', 'bytes');
            }
            if (name === 'audio') {
                const type = String(upstreamHeader(upstream.headers, 'content-type') || '');
                if (/^(application\/octet-stream|video\/mp4)$/i.test(type)) response.setHeader('content-type', 'audio/mp4');
            }
            if (request.method === 'HEAD') {
                response.end();
                try {
                    opened.request.abort();
                } catch {
                    // ignore
                }
                return;
            }
            opened.stream.on('error', () => {
                try {
                    response.destroy();
                } catch {
                    // ignore
                }
            });
            response.on('close', () => {
                try {
                    opened.stream.destroy();
                    opened.request.abort();
                } catch {
                    // ignore
                }
            });
            opened.stream.pipe(response);
            return;
        }

        const upstream = opened.upstream;
        response.statusCode = upstream.status;
        for (const header of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'cache-control']) {
            const value = upstream.headers.get(header);
            if (value) response.setHeader(header, value);
        }
        if (!upstream.headers.get('accept-ranges') && !upstream.headers.get('content-range')) {
            response.setHeader('accept-ranges', 'bytes');
        }
        if (name === 'audio') {
            const type = String(upstream.headers.get('content-type') || '');
            if (/^(application\/octet-stream|video\/mp4)$/i.test(type)) response.setHeader('content-type', 'audio/mp4');
        }
        if (request.method === 'HEAD' || !upstream.body) {
            response.end();
            try {
                if (upstream.body) await upstream.body.cancel();
            } catch {
                // ignore
            }
            return;
        }
        try {
            const stream = Readable.fromWeb(upstream.body);
            response.on('close', () => {
                try {
                    stream.destroy();
                } catch {
                    // ignore
                }
            });
            stream.on('error', () => {
                try {
                    response.destroy();
                } catch {
                    // ignore
                }
            });
            stream.pipe(response);
        } catch {
            response.destroy();
        }
    }

    const mediaStreamUrl = async (name, target, backups = []) => {
        try {
            await proxyStarted;
        } catch {
            // ignore
        }
        if (proxyError || !proxyPort) return target;
        let query = `src=${encodeURIComponent(target)}&token=${encodeURIComponent(proxyToken)}`;
        if (Array.isArray(backups) && backups.length > 0) {
            query += `&alts=${encodeURIComponent(JSON.stringify(backups.slice(0, 4)))}`;
        }
        return `http://127.0.0.1:${proxyPort}/${name}?${query}`;
    };

    const state = {
        loaded: false,
        loading: null,
        user: null,
        history: [],
        dislikes: new Set(),
        daily: null,
        titleComments: {},
        config: {
            recTaste: 'balanced',
            recTags: [],
            useBiliFeed: true,
            searchOrder: 'totalrank',
            mvQuality: '720p',
            recognizeSongTitle: false,
        },
        loginSessions: new Map(),
        loginWindow: null,
        navAt: 0,
        navUserAt: 0,
        navUser: null,
        wbiKeys: null,
        wbiAt: 0,
    };

    const viewCache = new Map();
    const audioCache = new Map();
    const videoCache = new Map();
    const lyricCache = new Map();
    const searchCache = new Map();
    const searchStreams = new Map();
    const relatedCache = new Map();
    const rankingCache = new Map();
    const newListCache = new Map();
    const rcmdCache = new Map();
    const favFolderCache = new Map();
    const favTrackCache = new Map();
    const seasonTrackCache = new Map();
    const seasonOwnerNames = new Map();
    const collectionCache = new Map();
    let fmQueue = [];
    let fmSeen = new Set();
    let saveTimer = null;

    // ---- persistent state ----------------------------------------------

    const ensureLoaded = () => {
        if (state.loaded) return Promise.resolve();
        if (state.loading) return state.loading;
        state.loading = (async () => {
            try {
                const [history, dislikes, daily, user, config, titleComments] = await Promise.all([
                    api.storage.get(STORAGE.history),
                    api.storage.get(STORAGE.dislikes),
                    api.storage.get(STORAGE.daily),
                    api.storage.get(STORAGE.user),
                    api.storage.get('config_v1'),
                    api.storage.get(STORAGE.titleComments),
                ]);
                if (Array.isArray(history)) {
                    state.history = history.filter((entry) => entry && typeof entry.bvid === 'string').slice(0, 300);
                }
                if (Array.isArray(dislikes)) {
                    state.dislikes = new Set(dislikes.filter((id) => typeof id === 'string'));
                }
                if (daily && typeof daily === 'object' && Array.isArray(daily.items)) {
                    state.daily = daily;
                }
                if (user && typeof user === 'object' && user.id) {
                    state.user = user;
                }
                if (config && typeof config === 'object') {
                    applyConfig(config);
                }
                if (titleComments && typeof titleComments === 'object') {
                    state.titleComments = titleComments;
                }
            } catch (error) {
                api.log.warn(`[Bilibili] could not read stored state: ${error.message}`);
            } finally {
                state.loaded = true;
                state.loading = null;
            }
        })();
        return state.loading;
    };

    const scheduleSave = () => {
        if (saveTimer) return;
        saveTimer = setTimeout(() => {
            saveTimer = null;
            saveState().catch(() => undefined);
        }, 800);
    };

    const saveState = async () => {
        try {
            await Promise.all([
                api.storage.set(STORAGE.history, state.history.slice(0, 300)),
                api.storage.set(STORAGE.dislikes, [...state.dislikes].slice(0, 2000)),
                api.storage.set(STORAGE.daily, state.daily),
                api.storage.set(STORAGE.user, state.user),
                api.storage.set(STORAGE.titleComments, state.titleComments),
                api.storage.set('config_v1', state.config),
            ]);
        } catch (error) {
            api.log.warn(`[Bilibili] could not save state: ${error.message}`);
        }
    };

    const applyConfig = (patch) => {
        if (!patch || typeof patch !== 'object') return;
        if (patch.recTaste === 'balanced' || patch.recTaste === 'familiar' || patch.recTaste === 'explore') {
            state.config.recTaste = patch.recTaste;
        }
        if (patch.recTags !== undefined) state.config.recTags = splitTags(patch.recTags);
        if (patch.useBiliFeed !== undefined) state.config.useBiliFeed = patch.useBiliFeed !== false;
        if (typeof patch.searchOrder === 'string' && /^(totalrank|click|pubdate|dm|stow|scores)$/.test(patch.searchOrder)) {
            state.config.searchOrder = patch.searchOrder;
        }
        if (patch.mvQuality === '480p' || patch.mvQuality === '720p' || patch.mvQuality === '1080p') {
            state.config.mvQuality = patch.mvQuality;
        }
        if (patch.recognizeSongTitle !== undefined) {
            state.config.recognizeSongTitle = patch.recognizeSongTitle === true;
        }
    };

    // ---- HTTP ----------------------------------------------------------

    const headersJson = () => ({
        'user-agent': BROWSER_UA,
        referer: REFERER,
        accept: 'application/json, text/plain, */*',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.6',
    });

    const fetchWithTimeout = async (url, init = {}) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        try {
            const response = await session.fetch(url, { ...init, signal: controller.signal });
            return response;
        } catch (error) {
            if (error && error.name === 'AbortError') {
                throw new BiliError('network', 'Bilibili request timed out');
            }
            throw new BiliError('network', `Bilibili request failed: ${textOf(error && error.message, 200)}`);
        } finally {
            clearTimeout(timer);
        }
    };

    const requestJson = async (url, options = {}) => {
        const response = await fetchWithTimeout(url, {
            method: 'GET',
            headers: { ...headersJson(), ...(options.headers || {}) },
        });
        const text = await response.text();
        let body = null;
        try {
            body = JSON.parse(text);
        } catch {
            throw new BiliError(
                'invalid-response',
                `Bilibili returned a non-JSON response (HTTP ${response.status})`,
                { httpStatus: response.status },
            );
        }
        if (!response.ok) {
            throw new BiliError(
                response.status === 412 || response.status === 429 ? 'network' : 'unavailable',
                `Bilibili returned HTTP ${response.status}`,
                { httpStatus: response.status },
            );
        }
        if (!options.allowAnyCode && body && typeof body.code === 'number' && body.code !== 0) {
            const error = errorFromBody(body);
            error.httpStatus = response.status;
            throw error;
        }
        return body;
    };

    // ---- WBI signing ---------------------------------------------------

    const wbiMixinKey = (imageKey, subKey) => {
        const joined = `${imageKey}${subKey}`;
        return WBI_MIXIN_TABLE.map((index) => joined[index] || '').join('').slice(0, 32);
    };

    const loadWbiKeys = async (force = false) => {
        if (!force && state.wbiKeys && now() - state.wbiAt < 10 * 60 * 1000) return state.wbiKeys;
        const nav = await requestJson(`${API_BASE}/x/web-interface/nav`, { allowAnyCode: true });
        const image = textOf(nav && nav.data && nav.data.wbi_img && nav.data.wbi_img.img_url, 500);
        const sub = textOf(nav && nav.data && nav.data.wbi_img && nav.data.wbi_img.sub_url, 500);
        const imageKey = image.split('/').pop().split('.')[0];
        const subKey = sub.split('/').pop().split('.')[0];
        if (!imageKey || !subKey) {
            throw new BiliError('network', 'Bilibili did not return WBI keys (risk control?)');
        }
        state.wbiKeys = wbiMixinKey(imageKey, subKey);
        state.wbiAt = now();
        return state.wbiKeys;
    };

    const signedQuery = async (params) => {
        const mixin = await loadWbiKeys();
        const values = {};
        for (const [key, value] of Object.entries(params)) {
            if (value === undefined || value === null || value === '') continue;
            values[key] = String(value).replace(/[!'()*]/g, '');
        }
        values.wts = String(Math.floor(now() / 1000));
        const query = Object.keys(values)
            .sort()
            .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(values[key])}`)
            .join('&');
        const signature = crypto.createHash('md5').update(query + mixin).digest('hex');
        return `${query}&w_rid=${signature}`;
    };

    // ---- item mapping --------------------------------------------------

    const itemFromAny = (raw, sourceTag = 'unknown') => {
        if (!raw || typeof raw !== 'object') return null;
        const bvid = parseBvid(firstString(raw.bvid, raw.bv_id, raw.link, raw.url));
        if (!bvid) return null;
        const title = decodeEntities(firstString(raw.title, raw.name, raw.subtitle));
        if (!title) return null;

        const owner = raw.owner && typeof raw.owner === 'object' ? raw.owner : null;
        const upper = raw.upper && typeof raw.upper === 'object' ? raw.upper : null;
        const artist = decodeEntities(firstString(
            owner && owner.name,
            upper && upper.name,
            raw.author,
            raw.uname,
            raw.creator,
        )) || '哔哩哔哩';
        const mid = firstString(
            owner && String(owner.mid),
            upper && String(upper.mid),
            raw.mid !== undefined ? String(raw.mid) : '',
            raw.uid !== undefined ? String(raw.uid) : '',
        );
        const cover = normalizeHttps(firstString(raw.pic, raw.cover, raw.cover_url, raw.img, raw.first_pic));
        const rawDuration = raw.duration !== undefined ? raw.duration : raw.duration_text;
        const durationSec = parseDurationText(rawDuration);
        const aid = firstString(
            raw.aid !== undefined ? String(raw.aid) : '',
            raw.id !== undefined && /^\d+$/.test(String(raw.id)) ? String(raw.id) : '',
            raw.avid !== undefined ? String(raw.avid) : '',
        );
        const tname = firstString(raw.tname, raw.type_name, raw.category);
        const tags = splitTags([
            ...(Array.isArray(raw.tags) ? raw.tags : []),
            ...(typeof raw.tag === 'string' ? raw.tag.split(/[,，]/) : []),
            tname,
        ]);
        const desc = decodeEntities(firstString(raw.desc, raw.description, raw.intro, raw.rcmd_reason)).slice(0, 280);
        const pubdate = Number(raw.pubdate || raw.pubtime || raw.ctime || raw.publish_time || 0) || 0;
        const attr = raw.attr !== undefined ? Number(raw.attr) : 0;
        if (Number.isFinite(attr) && attr !== 0) return null;

        return {
            bvid,
            aid,
            mid,
            title,
            artist,
            cover,
            durationSec,
            tname,
            tags,
            desc,
            pubdate,
            attrOk: true,
            sourceTag,
            score: 0,
        };
    };

    const songFromItem = (item, recognizedOverride) => {
        const tags = splitTags(item.tags || []);
        // The recognition only changes the label. bvid/cid/audio/subtitles
        // stay as they are, so the same video remains the same song.
        // Array.map() passes the index as the second argument, so only accept
        // a real recognition result here, never a stray number.
        const override = recognizedOverride && typeof recognizedOverride === 'object'
            && typeof recognizedOverride.title === 'string'
            ? recognizedOverride
            : undefined;
        const recognized = override !== undefined
            ? override
            : state.config.recognizeSongTitle
                ? recognizeSongTitle(item.title, item.desc, { artist: item.artist })
                : null;
        return {
            id: `bv:${item.bvid}`,
            // A custom kind lets the host know these songs' lyrics are the
            // video's own subtitles: never auto-match another provider's lyrics.
            kind: VIDEO_ITEM_KIND,
            title: recognized ? recognized.title : item.title,
            artists: [{ id: item.mid || '', name: item.artist || '哔哩哔哩', ref: false }],
            album: {
                id: '',
                name: item.tname || '哔哩哔哩',
                ref: false,
                ...(item.cover ? { coverUrl: item.cover } : {}),
            },
            ...(item.durationSec > 0 ? { durationMs: Math.round(item.durationSec * 1000) } : {}),
            ...(item.cover ? { coverUrl: item.cover } : {}),
            video: true,
            data: {
                bvid: item.bvid,
                aid: item.aid || '',
                cid: Number(item.cid) || 0,
                mid: item.mid || '',
                author: item.artist || '',
                tname: item.tname || '',
                tags,
                pubdate: item.pubdate || 0,
                desc: textOf(item.desc, 280),
                ...(recognized ? { rawTitle: item.title, titleSource: recognized.source } : {}),
            },
        };
    };

    const recognizeItemWithComment = (item, comment) => recognizeSongTitle(item.title, item.desc, {
        artist: item.artist,
        authorComment: comment,
    });

    // Only ask for the uploader's comment when the title/description pass
    // produced no confident name. Most songs never trigger a comment request.
    const songFromItemWithComment = async (item) => {
        const song = songFromItem(item);
        if (!song || !state.config.recognizeSongTitle) return song;
        if (song.data && song.data.rawTitle) return song;
        if (titleIsNonMusic(item.title)) return song;
        const comment = await fetchAuthorComment(item);
        if (!comment) return song;
        const recognized = recognizeItemWithComment(item, comment);
        return recognized ? songFromItem(item, recognized) : song;
    };

    // Batch variant for playlist/album pages. A page can have many tracks,
    // so cap the number of comment lookups per request and run them in small
    // chunks; cached results make later pages instant.
    const songsFromItems = async (items, options = {}) => {
        if (!options.comments) return items.map((item) => songFromItem(item));
        let remaining = Number.isFinite(options.commentLimit) ? options.commentLimit : 10;
        const output = [];
        for (let index = 0; index < items.length; index += 3) {
            const chunk = items.slice(index, index + 3);
            const values = await Promise.all(chunk.map(async (item) => {
                const song = songFromItem(item);
                if (!song || !state.config.recognizeSongTitle) return song;
                if (song.data && song.data.rawTitle) return song;
                if (titleIsNonMusic(item.title)) return song;
                if (remaining <= 0) return song;
                remaining -= 1;
                const comment = await fetchAuthorComment(item);
                if (!comment) return song;
                const recognized = recognizeItemWithComment(item, comment);
                return recognized ? songFromItem(item, recognized) : song;
            }));
            output.push(...values);
        }
        return output;
    };

    const songFromHistory = (entry) => {
        if (!entry || !entry.bvid) return null;
        return songFromItem({
            bvid: entry.bvid,
            title: entry.title || entry.bvid,
            artist: entry.artist || '哔哩哔哩',
            mid: entry.mid || '',
            cover: entry.cover || '',
            durationSec: entry.durationSec || 0,
            tname: entry.tname || '哔哩哔哩',
            tags: entry.tags || [],
            desc: '',
            pubdate: entry.pubdate || 0,
        });
    };

    const collectionFromItem = (item, tag) => ({
        bvid: item.bvid,
        title: item.title,
        artist: item.artist,
        mid: item.mid,
        cover: item.cover,
        durationSec: item.durationSec,
        tname: item.tname,
        tags: item.tags,
        desc: item.desc,
        pubdate: item.pubdate,
        tag,
    });

    // ---- search --------------------------------------------------------

    const fetchSearchPage = async (keyword, page, pageSize, order) => {
        const queryString = await signedQuery({
            search_type: 'video',
            keyword,
            page,
            page_size: pageSize,
            order,
            platform: 'pc',
        });
        let body;
        try {
            body = await requestJson(`${API_BASE}/x/web-interface/wbi/search/type?${queryString}`);
        } catch (error) {
            if (error.code !== 'network') throw error;
            // Keys or risk-control cookies may have rotated: retry once with fresh keys.
            await loadWbiKeys(true);
            const retryQuery = await signedQuery({
                search_type: 'video',
                keyword,
                page,
                page_size: pageSize,
                order,
                platform: 'pc',
            });
            body = await requestJson(`${API_BASE}/x/web-interface/wbi/search/type?${retryQuery}`);
        }
        const data = (body && body.data) || {};
        const list = Array.isArray(data.result) ? data.result : [];
        const items = list.map((entry) => itemFromAny(entry, 'search')).filter(Boolean);
        return {
            items,
            ...(Number.isFinite(Number(data.numResults)) ? { total: Number(data.numResults) } : {}),
            numPages: Number(data.numPages) || page,
        };
    };

    const searchVideos = async (query, limit, offset, order) => {
        await ensureLoaded();
        const keyword = textOf(String(query || '').trim(), 100);
        if (!keyword) return { items: [], total: 0, hasMore: false, nextOffset: offset };
        const pageSize = clamp(Math.max(Number(limit) || 20, 20), 20, 50);
        const start = Math.max(0, Number(offset) || 0);
        const wanted = clamp(Number(limit) || 20, 1, pageSize);
        const chosenOrder = order || state.config.searchOrder || 'totalrank';
        const key = `${keyword.toLowerCase()}|${pageSize}|${chosenOrder}`;
        let stream = searchStreams.get(key);
        if (!stream || now() - stream.at > 5 * 60 * 1000) {
            stream = {
                items: [],
                seen: new Set(),
                page: 0,
                numPages: Number.POSITIVE_INFINITY,
                total: undefined,
                at: now(),
                loading: null,
            };
            searchStreams.set(key, stream);
            while (searchStreams.size > 40) searchStreams.delete(searchStreams.keys().next().value);
        }
        const fillTo = start + wanted;
        while (stream.items.length < fillTo && stream.page < stream.numPages) {
            if (stream.loading) {
                await stream.loading;
                continue;
            }
            const nextPage = stream.page + 1;
            stream.loading = (async () => {
                const answer = await fetchSearchPage(keyword, nextPage, pageSize, chosenOrder);
                stream.page = nextPage;
                for (const item of answer.items) {
                    if (stream.seen.has(item.bvid)) continue;
                    stream.seen.add(item.bvid);
                    stream.items.push(item);
                }
                if (answer.total !== undefined) stream.total = answer.total;
                stream.numPages = answer.items.length > 0 ? answer.numPages : nextPage;
                if (answer.items.length === 0) stream.numPages = nextPage;
                stream.at = now();
            })().finally(() => {
                stream.loading = null;
            });
            try {
                await stream.loading;
            } catch (error) {
                searchStreams.delete(key);
                throw error;
            }
        }
        const items = stream.items.slice(start, start + wanted);
        return {
            items,
            ...(stream.total !== undefined ? { total: stream.total } : {}),
            hasMore: stream.page < stream.numPages || stream.items.length > start + items.length,
            nextOffset: start + items.length,
        };
    };

    // ---- video detail --------------------------------------------------

    const getView = async (bvid, force = false) => {
        const key = String(bvid || '');
        if (!key) throw new BiliError('invalid-response', 'Missing bvid');
        if (!force) {
            const cached = cacheGet(viewCache, key, 10 * 60 * 1000);
            if (cached) return cached;
        }
        const body = await requestJson(`${API_BASE}/x/web-interface/view?bvid=${encodeURIComponent(key)}`);
        const data = body && body.data;
        if (!data || !data.bvid) throw errorFromBody(body, 'Bilibili returned no video details');
        const pages = Array.isArray(data.pages) ? data.pages : [];
        const firstPage = pages[0] || null;
        const cid = Number(firstPage && firstPage.cid) || Number(data.cid) || 0;
        const multiPage = pages.length > 1;
        const durationSec = multiPage && firstPage
            ? Number(firstPage.duration) || 0
            : Number(data.duration) || 0;
        const item = itemFromAny({
            bvid: data.bvid,
            aid: data.aid,
            title: data.title,
            pic: data.pic,
            owner: data.owner,
            duration: durationSec,
            pubdate: data.pubdate,
            tname: data.tname,
            desc: data.desc,
            tag: data.tags ? data.tags.join(',') : '',
        }, 'view');
        if (!item) throw new BiliError('invalid-response', 'Bilibili returned a malformed video');
        const result = {
            ...item,
            cid,
            pageIndex: multiPage ? 1 : 0,
            pageCount: pages.length,
            pageTitle: multiPage && firstPage ? textOf(firstPage.part, 120) : '',
            durationSec,
        };
        lruSet(viewCache, key, result, 500);
        return result;
    };

    // ---- uploader comment fallback -------------------------------------
    //
    // Some uploaders put the song name only in their own pinned/first
    // comment ("歌名《…》"). The reply endpoint is public; only the comment
    // written by the video owner is used, never other users' replies, which
    // often quote unrelated songs. Results are cached locally.
    const COMMENT_TTL = 30 * 24 * 60 * 60 * 1000;
    const COMMENT_EMPTY_TTL = 24 * 60 * 60 * 1000;
    const commentInFlight = new Map();
    const pruneTitleComments = () => {
        const entries = Object.entries(state.titleComments);
        if (entries.length <= 800) return;
        entries.sort((left, right) => Number(left[1] && left[1].at) - Number(right[1] && right[1].at));
        for (const [key] of entries.slice(0, entries.length - 800)) delete state.titleComments[key];
    };
    const fetchAuthorComment = async (item) => {
        const bvid = item && item.bvid ? String(item.bvid) : '';
        if (!bvid) return '';
        const cached = state.titleComments[bvid];
        if (cached && typeof cached === 'object') {
            const age = now() - Number(cached.at || 0);
            if (age >= 0 && age < (cached.text ? COMMENT_TTL : COMMENT_EMPTY_TTL)) {
                return typeof cached.text === 'string' ? cached.text : '';
            }
        }
        if (commentInFlight.has(bvid)) return commentInFlight.get(bvid);
        const pending = (async () => {
            try {
                let aid = item.aid ? String(item.aid) : '';
                if (!aid) {
                    try {
                        aid = (await getView(bvid)).aid;
                    } catch {
                        return '';
                    }
                }
                if (!aid) return '';
                const body = await requestJson(
                    `${API_BASE}/x/v2/reply?oid=${encodeURIComponent(aid)}&type=1&sort=2&pn=1&ps=20`,
                    { allowAnyCode: true },
                );
                if (!body || body.code !== 0 || !body.data) return '';
                const data = body.data;
                const upperMid = firstString(data.upper && data.upper.mid);
                let message = data.upper && data.upper.top && data.upper.top.content
                    ? data.upper.top.content.message
                    : '';
                if (!message && Array.isArray(data.replies)) {
                    const own = data.replies.find((reply) => upperMid
                        && String(reply && reply.member && reply.member.mid) === String(upperMid));
                    message = own && own.content ? own.content.message : '';
                }
                const text = decodeEntities(String(message || '')).trim().slice(0, 280);
                state.titleComments[bvid] = { text, at: now() };
                pruneTitleComments();
                scheduleSave();
                return text;
            } catch {
                return '';
            }
        })();
        commentInFlight.set(bvid, pending);
        try {
            return await pending;
        } finally {
            commentInFlight.delete(bvid);
        }
    };

    const resolveSongData = async (song) => {
        const data = song && typeof song === 'object' && song.data && typeof song.data === 'object' ? song.data : {};
        let bvid = parseBvid(data.bvid || (song && song.id));
        if (!bvid) throw new BiliError('not-playable', 'This song has no Bilibili bvid');
        let cid = Number(data.cid) || 0;
        let aid = data.aid || '';
        let view = null;
        if (!cid || !aid) {
            view = await getView(bvid);
            cid = cid || view.cid;
            aid = aid || view.aid;
        }
        return {
            bvid,
            cid,
            aid,
            title: (song && song.title) || (view && view.title) || bvid,
            artist: (song && Array.isArray(song.artists) && song.artists[0] && song.artists[0].name) || (view && view.artist) || '',
            durationSec: Number(data.durationSec) || (view && view.durationSec) || (song && song.durationMs ? song.durationMs / 1000 : 0),
            tags: splitTags(data.tags || (view && view.tags) || []),
            tname: data.tname || (view && view.tname) || '',
            cover: (song && song.coverUrl) || (view && view.cover) || '',
            pubdate: Number(data.pubdate) || (view && view.pubdate) || 0,
            mid: data.mid || (view && view.mid) || '',
        };
    };

    // ---- audio ---------------------------------------------------------

    const fetchPlayInfo = async (bvid, cid, qn, fnval) => {
        const url =
            `${API_BASE}/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}` +
            `&qn=${encodeURIComponent(qn)}&fnval=${encodeURIComponent(fnval)}&fourk=1&platform=pc`;
        const body = await requestJson(url);
        return (body && body.data) || {};
    };

    const audioRank = (entry) => {
        const id = Number(entry && (entry.id || entry.audio_id));
        if (id === 30251) return 5; // Hi-Res FLAC
        if (id === 30250) return 4; // Dolby
        if (id === 30280) return 3; // 192K
        if (id === 30232) return 2; // 132K
        if (id === 30216) return 1; // 64K
        return 0;
    };

    const pickAudio = (data, quality) => {
        const dash = (data && data.dash) || {};
        const entries = [
            ...(Array.isArray(dash.audio) ? dash.audio : []),
            ...(dash.dolby && dash.dolby.audio ? [dash.dolby.audio] : []),
            ...(dash.flac && dash.flac.audio ? [dash.flac.audio] : []),
        ].filter((entry) => entry && (entry.baseUrl || entry.base_url));
        if (entries.length === 0) {
            const durl = data && Array.isArray(data.durl) ? data.durl[0] : null;
            const url = normalizeHttps(durl && durl.url);
            return url ? { url, backupUrls: [], quality: 'high', rank: 2, codec: '' } : null;
        }
        const sorted = entries.slice().sort((a, b) => audioRank(b) - audioRank(a));
        let chosen = null;
        if (quality === 'standard') {
            chosen = sorted.filter((entry) => audioRank(entry) <= 2).sort((a, b) => audioRank(a) - audioRank(b))[0] || sorted[sorted.length - 1];
        } else if (quality === 'high') {
            chosen = sorted.find((entry) => audioRank(entry) === 3) || sorted.find((entry) => audioRank(entry) === 2) || sorted[0];
        } else {
            chosen = sorted[0];
        }
        const rank = audioRank(chosen);
        const actualQuality = rank >= 4 ? 'lossless' : rank >= 2 ? 'high' : 'standard';
        const url = normalizeHttps(chosen.baseUrl || chosen.base_url);
        if (!url) return null;
        const backups = [
            ...(Array.isArray(chosen.backupUrl) ? chosen.backupUrl : []),
            ...(Array.isArray(chosen.backup_url) ? chosen.backup_url : []),
        ].map(normalizeHttps).filter(Boolean);
        return {
            url,
            backupUrls: [...new Set(backups)],
            quality: actualQuality,
            rank,
            codec: textOf(chosen.codecs, 80),
        };
    };

    const getAudioSource = async (song, quality) => {
        const resolved = await resolveSongData(song);
        const wantedQuality = quality === 'standard' || quality === 'high' ? quality : 'lossless';
        const cacheKey = `${resolved.bvid}:${resolved.cid}:${wantedQuality}`;
        const cached = cacheGet(audioCache, cacheKey, 3 * 60 * 1000);
        if (cached) {
            recordPlay(song, resolved);
            return cached;
        }
        const qn = wantedQuality === 'standard' ? 64 : wantedQuality === 'high' ? 132 : 192;
        let info;
        try {
            info = await fetchPlayInfo(resolved.bvid, resolved.cid, qn, 4048);
        } catch (error) {
            if (wantedQuality === 'lossless') {
                info = await fetchPlayInfo(resolved.bvid, resolved.cid, 132, 4048);
            } else {
                throw error;
            }
        }
        let picked = pickAudio(info, wantedQuality);
        if (!picked && wantedQuality !== 'standard') {
            const fallback = await fetchPlayInfo(resolved.bvid, resolved.cid, 64, 16);
            picked = pickAudio(fallback, 'standard');
        }
        if (!picked) throw new BiliError('not-playable', 'Bilibili returned no playable audio stream');
        const result = {
            // Some Bilibili audio CDNs (partner edges) require the Referer header,
            // which a browser media element cannot send. Stream through the host
            // with Range support instead of handing out the raw address.
            url: await mediaStreamUrl('audio', picked.url, picked.backupUrls),
            quality: picked.quality,
            expiresAt: now() + AUDIO_URL_TTL_MS,
        };
        lruSet(audioCache, cacheKey, result, 200);
        recordPlay(song, resolved);
        return result;
    };

    // ---- video (MV background) ----------------------------------------

    const videoRank = (entry) => Number(entry && (entry.id || entry.quality)) || 0;

    const pickVideo = (data, requestedQn) => {
        const durl = data && Array.isArray(data.durl) ? data.durl[0] : null;
        const durlUrl = normalizeHttps(durl && durl.url);
        if (durlUrl) {
            const backups = [
                ...(Array.isArray(durl.backupUrl) ? durl.backupUrl : []),
                ...(Array.isArray(durl.backup_url) ? durl.backup_url : []),
            ].map(normalizeHttps).filter(Boolean);
            return {
                url: durlUrl,
                backupUrls: [...new Set(backups)],
                quality: Number(data.quality) || requestedQn,
                kind: 'progressive',
            };
        }
        const videos = data && data.dash && Array.isArray(data.dash.video) ? data.dash.video.slice() : [];
        if (videos.length === 0) return null;
        videos.sort((a, b) => Number(b.height || 0) - Number(a.height || 0) || Number(b.bandwidth || 0) - Number(a.bandwidth || 0));
        const chosen = videos[0];
        const url = normalizeHttps(chosen.baseUrl || chosen.base_url);
        if (!url) return null;
        const backups = [
            ...(Array.isArray(chosen.backupUrl) ? chosen.backupUrl : []),
            ...(Array.isArray(chosen.backup_url) ? chosen.backup_url : []),
        ].map(normalizeHttps).filter(Boolean);
        return {
            url,
            backupUrls: [...new Set(backups)],
            quality: Number(chosen.height) || requestedQn,
            kind: 'dash',
        };
    };

    const getVideoSource = async (song) => {
        const resolved = await resolveSongData(song);
        const requested = state.config.mvQuality === '480p' ? 32 : state.config.mvQuality === '1080p' ? 80 : 64;
        const cacheKey = `${resolved.bvid}:${resolved.cid}:${requested}`;
        const cached = cacheGet(videoCache, cacheKey, 3 * 60 * 1000);
        if (cached) return cached;

        const attempts = requested === 64 ? [64, 32] : requested === 80 ? [80, 64, 32] : [32];
        let picked = null;
        let lastError = null;
        for (const qn of attempts) {
            let info;
            try {
                // fnval=0 asks for a progressive MP4 (video + audio), which a <video> plays directly.
                info = await fetchPlayInfo(resolved.bvid, resolved.cid, qn, 0);
            } catch (error) {
                // A higher quality can need an account or a permission the lower ones do
                // not; keep trying the lower qualities before giving up.
                lastError = error;
                continue;
            }
            picked = pickVideo(info, qn);
            if (picked) break;
        }
        if (!picked) {
            try {
                const info = await fetchPlayInfo(resolved.bvid, resolved.cid, requested, 16);
                picked = pickVideo(info, requested);
            } catch (error) {
                lastError = lastError || error;
                picked = null;
            }
        }
        if (!picked) {
            if (lastError && (lastError.code === 'region-restricted' || lastError.code === 'auth-required')) {
                throw lastError;
            }
            throw new BiliError('not-playable', 'Bilibili returned no video stream for MV mode');
        }
        const result = {
            url: await mediaStreamUrl('mv', picked.url, picked.backupUrls),
            backupUrls: [],
            quality: picked.quality,
            kind: picked.kind,
            expiresAt: now() + VIDEO_URL_TTL_MS,
        };
        lruSet(videoCache, cacheKey, result, 100);
        return result;
    };

    // ---- lyrics (video subtitles) -------------------------------------

    const subtitleFamily = (value) => {
        const lan = String(value || '').toLowerCase();
        if (!lan) return '';
        if (lan === 'zh-hant' || lan.startsWith('zh-hant') || lan.startsWith('zh-tw') || lan.startsWith('zh-hk')) return 'zh-hant';
        if (lan.startsWith('zh') || lan.startsWith('ai-zh')) return 'zh';
        if (lan.startsWith('en')) return 'en';
        if (lan.startsWith('ja')) return 'ja';
        return lan;
    };

    const subtitleScore = (subtitle, preferredLan = '') => {
        const lan = String((subtitle && subtitle.lan) || '').toLowerCase();
        const doc = String((subtitle && subtitle.lan_doc) || '').toLowerCase();
        const family = subtitleFamily(lan);
        let score = family === 'zh' ? 30 : family === 'zh-hant' ? 25 : family === 'en' ? 20 : family === 'ja' ? 15 : 10;
        if (preferredLan) {
            const preferred = String(preferredLan).toLowerCase();
            if (lan === preferred) score += 50;
            else if (family && family === subtitleFamily(preferred)) score += 35;
        }
        // A manual subtitle of the same language is a better default than an AI one.
        if (lan.startsWith('ai-') || doc.includes('自动') || doc.includes('ai字幕')) score -= 5;
        return score;
    };

    const subtitleInfo = (body) => {
        const subtitle = body && body.data && body.data.subtitle;
        return {
            preferred: subtitle && typeof subtitle.lan === 'string' ? subtitle.lan : '',
            list: subtitle && Array.isArray(subtitle.subtitles) ? subtitle.subtitles : [],
            needLogin: Boolean(body && body.data && body.data.need_login_subtitle),
        };
    };

    const vttTime = (seconds) => {
        const total = Math.max(0, Number(seconds) || 0);
        const hours = Math.floor(total / 3600);
        const minutes = Math.floor((total % 3600) / 60);
        const secs = Math.floor(total % 60);
        const millis = Math.min(999, Math.round((total - Math.floor(total)) * 1000));
        const pad = (value, size = 2) => String(value).padStart(size, '0');
        return `${pad(hours)}:${pad(minutes)}:${pad(secs)}.${pad(millis, 3)}`;
    };

    const cuesToVtt = (cues) => {
        const lines = ['WEBVTT', ''];
        let count = 0;
        for (const cue of cues) {
            if (!cue || typeof cue.content !== 'string') continue;
            const start = Number(cue.from);
            const end = Number(cue.to);
            const content = cue.content
                .replace(/\r/g, '')
                .replace(/&/g, '&amp;')
                .replace(/</g, '‹')
                .replace(/>/g, '›')
                .trim();
            if (!content || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
            lines.push(`${vttTime(start)} --> ${vttTime(end)}`, content, '');
            count += 1;
        }
        return count > 0 ? lines.join('\n') : '';
    };

    // `subtitle_url_v2` is a new obfuscated address (`subtitle.bilibili.com`
    // with control bytes) that cannot be fetched as a URL; the classic
    // `subtitle_url` still serves the JSON cues.
    const subtitleUrl = (entry) => normalizeHttps(entry && entry.subtitle_url);

    // Bilibili's AI subtitle files are named "<aid><cid>...". The unsigned
    // player/v2 endpoint has been seen answering with another video's AI
    // track (a completely different dialogue) while still reporting our aid
    // and cid; the signed endpoint is stable. Check the file name before
    // trusting a list so a stray answer never becomes lyrics.
    const subtitleListOwned = (info, resolved) => {
        const list = info && Array.isArray(info.list) ? info.list : [];
        if (list.length === 0) return false;
        const expected = `${resolved.aid || ''}${resolved.cid || ''}`;
        if (!expected || !resolved.aid) return true;
        const primary = list.find((entry) => {
            const lan = String((entry && entry.lan) || '').toLowerCase();
            return lan === 'ai-zh' || lan === 'zh-cn' || lan === 'zh-hans';
        });
        if (!primary) return true;
        const url = subtitleUrl(primary);
        if (!url || !url.includes('/ai_subtitle/prod/')) return true;
        const name = url.split('/ai_subtitle/prod/')[1].split('?')[0];
        return !name || name.startsWith(expected);
    };

    const fetchPlayerInfo = async (resolved) => {
        let last = null;
        for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
                const query = await signedQuery({ bvid: resolved.bvid, cid: resolved.cid, aid: resolved.aid });
                const body = await requestJson(`${API_BASE}/x/player/wbi/v2?${query}`, { allowAnyCode: true });
                const info = subtitleInfo(body);
                last = { body, info, valid: true };
                if (info.list.length === 0) return last;
                if (subtitleListOwned(info, resolved)) return last;
                last.valid = false;
                api.log.warn('[Bilibili] player/wbi/v2 answered with another video\'s subtitle tracks; retrying');
            } catch (error) {
                api.log.warn(`[Bilibili] player/wbi/v2 failed: ${error.message}`);
            }
            if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 350));
        }
        return last || { body: null, info: { preferred: '', list: [], needLogin: false }, valid: false };
    };

    const getLyrics = async (song) => {
        const resolved = await resolveSongData(song);
        const cacheKey = `${resolved.bvid}:${resolved.cid}`;
        const cached = cacheGet(lyricCache, cacheKey, 30 * 60 * 1000);
        if (cached) return cached.value;

        // The signed endpoint first: the unsigned one is the one that has
        // returned subtitles of an unrelated video.
        const signed = await fetchPlayerInfo(resolved);
        let info = signed.valid
            ? signed.info
            : { preferred: '', list: [], needLogin: false };
        if (!signed.valid || info.list.length === 0) {
            try {
                const body = await requestJson(
                    `${API_BASE}/x/player/v2?bvid=${encodeURIComponent(resolved.bvid)}&cid=${encodeURIComponent(resolved.cid)}`,
                    { allowAnyCode: true },
                );
                const plainInfo = subtitleInfo(body);
                if (plainInfo.list.length > 0 && subtitleListOwned(plainInfo, resolved)) {
                    info = plainInfo;
                }
            } catch (error) {
                api.log.warn(`[Bilibili] player/v2 failed: ${error.message}`);
            }
        }
        if (info.list.length === 0 && info.needLogin) {
            api.log.info('[Bilibili] this video has subtitles, but Bilibili requires a signed-in account to list them');
        }
        if (info.list.length > 0 && !subtitleListOwned(info, resolved)) {
            api.log.warn('[Bilibili] refusing subtitle tracks that belong to another video');
            info = { ...info, list: [] };
        }
        const candidates = info.list
            .filter((entry) => entry && entry.subtitle_url)
            .map((entry) => ({ entry, score: subtitleScore(entry, info.preferred) }))
            .sort((a, b) => b.score - a.score);
        const duration = Number(resolved.durationSec) || 0;
        for (const { entry } of candidates.slice(0, 4)) {
            const url = subtitleUrl(entry);
            if (!url) continue;
            try {
                const subtitle = await requestJson(url, { allowAnyCode: true, headers: { referer: REFERER } });
                const cues = Array.isArray(subtitle && subtitle.body) ? subtitle.body : [];
                const lastTo = cues.reduce((max, cue) => {
                    const to = Number(cue && cue.to);
                    return Number.isFinite(to) && to > max ? to : max;
                }, 0);
                // A track that runs far past the video is another video's
                // file that slipped through; drop it instead of showing it.
                if (duration > 30 && lastTo > duration * 1.4 + 20) {
                    api.log.warn(`[Bilibili] subtitle track ${entry.lan || '?'} runs ${Math.round(lastTo)}s for a ${Math.round(duration)}s video; dropping`);
                    continue;
                }
                const text = cuesToVtt(cues);
                if (text) {
                    api.log.info(`[Bilibili] subtitle track: ${entry.lan || '?'} ${entry.lan_doc || ''}`.trim());
                    const result = { main: { format: 'vtt', text } };
                    lruSet(lyricCache, cacheKey, { value: result }, 200);
                    return result;
                }
            } catch (error) {
                api.log.warn(`[Bilibili] subtitle fetch failed: ${error.message}`);
            }
        }
        lruSet(lyricCache, cacheKey, { value: null }, 200);
        return null;
    };

    // ---- account / login ----------------------------------------------

    const fetchNav = async () => {
        const body = await requestJson(`${API_BASE}/x/web-interface/nav`, { allowAnyCode: true });
        return body || {};
    };

    const userFromNav = (nav) => {
        const data = (nav && nav.data) || {};
        if (!data.isLogin || !data.mid) return null;
        return {
            id: String(data.mid),
            nickname: textOf(data.uname, 80) || `B站用户 ${String(data.mid).slice(-4)}`,
            ...(normalizeHttps(data.face) ? { avatarUrl: normalizeHttps(data.face) } : {}),
            ...(Number.isFinite(Number(data.vipType)) ? { vipType: Number(data.vipType) } : {}),
        };
    };

    const getLoginStatus = async (force = false) => {
        await ensureLoaded();
        if (!force && state.navUser && now() - state.navUserAt < 60 * 1000) return state.navUser;
        try {
            const nav = await fetchNav();
            state.navUserAt = now();
            const user = userFromNav(nav);
            if (user) {
                state.user = user;
                state.navUser = user;
                scheduleSave();
                return user;
            }
            // A signed-out answer. Keep a previously stored account only on a transient failure,
            // not on an explicit signed-out answer.
            state.user = null;
            state.navUser = null;
            scheduleSave();
            return null;
        } catch (error) {
            // Network trouble: keep showing the stored account rather than signing the user out.
            if (state.user) return state.user;
            throw error;
        }
    };

    const clearSessionCookies = async () => {
        try {
            const electronSession = electron().session.fromPartition(session.partition);
            await electronSession.clearStorageData({ storages: ['cookies', 'localstorage'] });
        } catch (error) {
            api.log.warn(`[Bilibili] could not clear sign-in cookies: ${error.message}`);
        }
    };

    const invalidateAccountCaches = () => {
        lyricCache.clear();
        audioCache.clear();
        videoCache.clear();
        favFolderCache.clear();
        favTrackCache.clear();
        seasonTrackCache.clear();
        seasonOwnerNames.clear();
        favoriteSeedCache.at = 0;
        collectionCache.clear();
        rcmdCache.clear();
        state.daily = null;
        fmQueue = [];
        fmSeen = new Set();
        state.navAt = 0;
        state.navUserAt = 0;
        scheduleSave();
    };

    const logout = async () => {
        state.user = null;
        state.navUser = null;
        state.navUserAt = 0;
        closeLoginWindow();
        await clearSessionCookies();
        invalidateAccountCaches();
        scheduleSave();
    };

    const closeLoginWindow = () => {
        if (!state.loginWindow) return;
        try {
            if (!state.loginWindow.isDestroyed()) state.loginWindow.close();
        } catch {
            // ignore
        }
        state.loginWindow = null;
    };

    const LOGIN_TAB_LABELS = {
        'phone-sms': ['短信登录', 'SMS login', 'Sign in with SMS'],
        'phone-password': ['密码登录', 'Password login', 'Sign in with password'],
        qr: ['扫码登录', 'Scan to login', 'QR code login'],
    };

    // The passport page is a React app: its tabs appear a little after the
    // document is ready. Clicking the tab by its visible text keeps the mod
    // independent of Bilibili's current class names.
    const loginTabScript = (labels) => `(() => {
        const wanted = ${JSON.stringify(labels)};
        const nodes = Array.from(document.querySelectorAll('button, a, li, div, span'));
        const matches = [];
        for (const node of nodes) {
            try {
                if (!node.getClientRects || node.getClientRects().length === 0) continue;
                const text = String(node.textContent || '').replace(/\\s+/g, '');
                if (wanted.some((label) => text === label || (text.includes(label) && text.length <= label.length + 12))) {
                    matches.push(node);
                }
            } catch {
                // ignore
            }
        }
        matches.sort((a, b) => String(a.textContent || '').length - String(b.textContent || '').length);
        const target = matches[0];
        if (!target) return false;
        target.click();
        return true;
    })()`;

    const selectLoginTab = (win, method) => {
        const labels = LOGIN_TAB_LABELS[method];
        if (!labels || !win || !win.webContents || typeof win.webContents.executeJavaScript !== 'function') return;
        let attempts = 0;
        let clicked = false;
        const trySelect = () => {
            if (clicked) return;
            try {
                if (!state.loginWindow || state.loginWindow !== win) return;
                if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return;
            } catch {
                return;
            }
            let running;
            try {
                running = win.webContents.executeJavaScript(loginTabScript(labels), true);
            } catch {
                running = null;
            }
            Promise.resolve(running).then((selected) => {
                if (selected) {
                    clicked = true;
                    return;
                }
                if (attempts < 24) {
                    attempts += 1;
                    setTimeout(trySelect, 500);
                }
            }).catch(() => {
                if (attempts < 24) {
                    attempts += 1;
                    setTimeout(trySelect, 500);
                }
            });
        };
        setTimeout(trySelect, 500);
        try {
            if (win.webContents.on) {
                win.webContents.on('did-finish-load', () => {
                    if (clicked) return;
                    attempts = 0;
                    setTimeout(trySelect, 300);
                });
            }
        } catch {
            // ignore
        }
    };

    const openLoginWindow = async (key) => {
        const login = state.loginSessions.get(key);
        if (!login) throw new BiliError('unavailable', 'This sign-in session has expired');
        if (state.loginWindow && !state.loginWindow.isDestroyed()) {
            selectLoginTab(state.loginWindow, login.method);
            state.loginWindow.show();
            state.loginWindow.focus();
            return;
        }
        let win;
        try {
            win = api.windows.hidden({
                width: 480,
                height: 780,
                title: '哔哩哔哩登录',
                session: SESSION_NAME,
                backgroundThrottling: false,
                autoHideMenuBar: true,
                minimizable: false,
                maximizable: false,
            });
        } catch (error) {
            throw new BiliError('unavailable', `Could not open the sign-in window: ${error.message}`);
        }
        state.loginWindow = win;
        state.loginSessions.set(key, { ...login, window: win });
        try {
            if (win.webContents && win.webContents.setUserAgent) win.webContents.setUserAgent(BROWSER_UA);
            if (win.webContents && win.webContents.setWindowOpenHandler) {
                win.webContents.setWindowOpenHandler(({ url }) => {
                    try {
                        const parsed = new URL(url);
                        const allowed = /(^|\.)bilibili\.com$/.test(parsed.hostname) || parsed.hostname === 'b23.tv';
                        if (allowed) win.loadURL(url);
                        else electron().shell.openExternal(url);
                    } catch {
                        // ignore
                    }
                    return { action: 'deny' };
                });
            }
            if (win.webContents && win.webContents.on) {
                win.webContents.on('will-navigate', (event, url) => {
                    try {
                        const parsed = new URL(url);
                        const allowed = /(^|\.)bilibili\.com$/.test(parsed.hostname) || parsed.hostname === 'b23.tv';
                        if (!allowed) {
                            event.preventDefault();
                            electron().shell.openExternal(url);
                        }
                    } catch {
                        // ignore
                    }
                });
            }
        } catch {
            // Some window options are not available on every platform.
        }
        win.once('closed', () => {
            if (state.loginWindow === win) state.loginWindow = null;
            const current = state.loginSessions.get(key);
            if (current) state.loginSessions.set(key, { ...current, closed: true, window: null });
        });
        try {
            win.once('ready-to-show', () => {
                try {
                    win.show();
                    win.focus();
                } catch {
                    // ignore
                }
            });
        } catch {
            // ignore
        }
        win.loadURL('https://passport.bilibili.com/login');
        selectLoginTab(win, login.method);
        // Fallback: some pages never fire ready-to-show (a blocked load, for example).
        setTimeout(() => {
            try {
                if (state.loginWindow === win && !win.isDestroyed() && !win.isVisible()) {
                    win.show();
                    win.focus();
                }
            } catch {
                // ignore
            }
        }, 1500);
    };

    const normalizeLoginMethod = (methodId) => {
        const value = String(methodId || '').trim().toLowerCase();
        if (value === 'phone-sms' || value === 'sms' || value === 'phone') return 'phone-sms';
        if (value === 'phone-password' || value === 'password') return 'phone-password';
        if (value === 'qr' || value === 'qrcode') return 'qr';
        return 'web';
    };

    const startLogin = async (methodId) => {
        const key = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
        state.loginSessions.set(key, {
            key,
            method: normalizeLoginMethod(methodId),
            openedAt: now(),
            window: null,
            closed: false,
            lastPollAt: 0,
        });
        return key;
    };

    const checkLogin = async (key) => {
        const login = state.loginSessions.get(key);
        if (!login) return { state: 'expired' };
        if (now() - Number(login.lastPollAt || 0) < 1500) {
            return { state: 'waiting' };
        }
        login.lastPollAt = now();
        try {
            const nav = await fetchNav();
            const user = userFromNav(nav);
            if (user) {
                state.user = user;
                state.navUser = user;
                state.navUserAt = now();
                state.loginSessions.delete(key);
                closeLoginWindow();
                invalidateAccountCaches();
                scheduleSave();
                return { state: 'confirmed' };
            }
        } catch (error) {
            return { state: 'waiting' };
        }
        if (now() - login.openedAt > LOGIN_TTL_MS) {
            state.loginSessions.delete(key);
            closeLoginWindow();
            return { state: 'expired' };
        }
        if (login.closed) {
            state.loginSessions.delete(key);
            return { state: 'error', message: '登录窗口已关闭，请重试', transient: true };
        }
        return { state: 'waiting' };
    };

    const cancelLogin = async (key) => {
        state.loginSessions.delete(key);
        closeLoginWindow();
    };

    const parseCookiePairs = (raw) => {
        const input = String(raw || '').trim().replace(/^cookie:\s*/i, '');
        if (!input) return [];
        const pairs = [];
        if (!input.includes('=')) {
            if (input.length >= 8) pairs.push(['SESSDATA', input]);
            return pairs;
        }
        const attributes = new Set(['path', 'domain', 'expires', 'max-age', 'samesite', 'secure', 'httponly', 'priority', 'partitioned']);
        for (const part of input.split(/[;\n]+/)) {
            const at = part.indexOf('=');
            if (at <= 0) continue;
            const name = part.slice(0, at).trim();
            const value = part.slice(at + 1).trim().replace(/^"|"$/g, '');
            if (!/^[A-Za-z0-9_-]+$/.test(name) || !value) continue;
            if (attributes.has(name.toLowerCase())) continue;
            pairs.push([name, value]);
            if (pairs.length >= 24) break;
        }
        return pairs;
    };

    const loginWithCookie = async (raw) => {
        const pairs = parseCookiePairs(raw);
        const sessdata = pairs.find(([name]) => name === 'SESSDATA');
        if (!sessdata) throw new BiliError('auth-required', 'Cookie 里没有 SESSDATA');
        let electronSession;
        try {
            electronSession = electron().session.fromPartition(session.partition);
        } catch (error) {
            throw new BiliError('unavailable', `无法访问登录会话：${error.message}`);
        }
        for (const [name, value] of pairs) {
            const httpOnly = name === 'SESSDATA' || name === 'DedeUserID__ckMd5';
            try {
                await electronSession.cookies.set({
                    url: 'https://www.bilibili.com/',
                    name,
                    value,
                    domain: '.bilibili.com',
                    path: '/',
                    secure: true,
                    httpOnly,
                    sameSite: 'no_restriction',
                    expirationDate: Math.floor(now() / 1000) + 180 * 24 * 60 * 60,
                });
            } catch (error) {
                throw new BiliError('unavailable', `写入 Cookie ${name} 失败：${error.message}`);
            }
        }
        const user = await getLoginStatus(true);
        if (!user) throw new BiliError('auth-required', 'Cookie 无效或已过期');
        state.loginSessions.clear();
        closeLoginWindow();
        invalidateAccountCaches();
        return user;
    };

    // ---- favorites -----------------------------------------------------

    const fetchFavoriteFolders = async (uid, force = false) => {
        const key = String(uid);
        if (!force) {
            const cached = cacheGet(favFolderCache, key, 2 * 60 * 1000);
            if (cached) return cached;
        }
        const folders = [];
        const seen = new Set();
        const collect = async (kind, urlBase) => {
            for (let page = 1; page <= 5; page += 1) {
                let body;
                try {
                    body = await requestJson(`${urlBase}&pn=${page}&ps=100&web_location=333.1387`);
                } catch (error) {
                    if (page === 1) {
                        if (kind === 'collected') return;
                        throw error;
                    }
                    break;
                }
                const data = (body && body.data) || {};
                const list = Array.isArray(data.list) ? data.list : [];
                for (const raw of list) {
                    const id = String(raw && (raw.id || raw.media_id) || '');
                    if (!id || seen.has(`${kind}:${id}`)) continue;
                    // The collected-folder endpoint also returns UGC seasons
                    // ("合集") as type 21. They are not favorite folders: a
                    // resource/list lookup with their id reads the wrong
                    // folder (or nothing), so they need the season archives
                    // API and both the owner mid and the season id.
                    const isSeason = kind === 'collected' && Number(raw.type) === 21;
                    const ownerMid = String(raw.mid || (raw.upper && raw.upper.mid) || '');
                    if (isSeason && !ownerMid) continue;
                    if (isSeason) {
                        const ownerName = decodeEntities((raw.upper && raw.upper.name) || '');
                        if (ownerName) seasonOwnerNames.set(`${ownerMid}:${id}`, ownerName);
                    }
                    seen.add(`${kind}:${id}`);
                    folders.push({
                        id,
                        kind: isSeason ? 'season' : kind,
                        ...(isSeason ? { ownerMid } : {}),
                        title: decodeEntities(raw.title) || (isSeason ? '合集' : '收藏夹'),
                        cover: normalizeHttps(raw.cover),
                        mediaCount: Number(raw.media_count) || 0,
                        intro: decodeEntities(raw.intro || ''),
                        mtime: Number(raw.mtime || raw.ctime || 0) || 0,
                        creator: raw.upper || null,
                    });
                }
                const count = Number(data.count) || 0;
                if (list.length < 100 || (count > 0 && folders.filter((folder) => folder.kind === kind).length >= count)) break;
            }
        };
        await collect(
            'created',
            `${API_BASE}/x/v3/fav/folder/created/list?up_mid=${encodeURIComponent(key)}`,
        );
        await collect(
            'collected',
            `${API_BASE}/x/v3/fav/folder/collected/list?up_mid=${encodeURIComponent(key)}&platform=web`,
        );
        // Own favorites first, then by size.
        folders.sort((a, b) => {
            const rank = (folder) => (folder.kind === 'created' ? 0 : 1);
            return rank(a) - rank(b) || b.mediaCount - a.mediaCount;
        });
        lruSet(favFolderCache, key, folders, 20);
        return folders;
    };

    const collectionFromFolder = (folder, uid) => {
        const isSeason = folder.kind === 'season';
        const id = isSeason
            ? `season:${folder.ownerMid}:${folder.id}`
            : `${folder.kind === 'collected' ? 'favc' : 'fav'}:${folder.id}`;
        return {
            id,
            type: 'playlist',
            name: folder.title,
            ...(folder.cover ? { coverUrl: folder.cover } : {}),
            ...(folder.intro ? { description: folder.intro } : {}),
            trackCount: folder.mediaCount,
            isOwned: !isSeason && folder.kind === 'created' && String(uid) === String(state.user && state.user.id),
            ...(folder.creator && (folder.creator.name || folder.creator.uname)
                ? {
                    creator: {
                        id: String(folder.creator.mid || ''),
                        nickname: textOf(folder.creator.name || folder.creator.uname, 80),
                    },
                }
                : {}),
            ...(folder.mtime ? { updatedAt: folder.mtime * 1000 } : {}),
        };
    };

    // The library's album shelf has no Bilibili counterpart, so favorite
    // folders (created and collected) are exposed there as albums. They keep
    // the fav:/favc: ids, so the playlist and album views share one cache and
    // open the same tracks.
    const albumFromFolder = (folder, uid) => {
        const base = collectionFromFolder(folder, uid);
        const creator = base.creator
            || (state.user && String(uid) === String(state.user.id)
                ? { id: state.user.id, nickname: state.user.nickname || '哔哩哔哩' }
                : null);
        return {
            ...base,
            type: 'album',
            isLiked: true,
            ...(creator
                ? {
                    creator,
                    artists: [{ id: creator.id || '', name: creator.nickname || '哔哩哔哩', ref: false }],
                }
                : {}),
        };
    };

    const parseFavoriteId = (input) => {
        const match = /^(fav|favc):(\d+)$/.exec(String(input || ''));
        return match ? { kind: match[1] === 'favc' ? 'collected' : 'created', mediaId: match[2] } : null;
    };

    // Collected UGC seasons (合集) are not favorite folders. Their ids are
    // only unique together with the owner's mid, so both are carried in the
    // collection id.
    const parseSeasonId = (input) => {
        const match = /^season:(\d+):(\d+)$/.exec(String(input || ''));
        return match ? { mid: match[1], seasonId: match[2] } : null;
    };

    const SEASON_PAGE_SIZE = 100;

    const fetchSeasonArchivesPage = async (mid, seasonId, page) => {
        const pageNum = Math.max(1, Number(page) || 1);
        const ownerName = seasonOwnerNames.get(`${mid}:${seasonId}`) || '';
        const key = `${mid}:${seasonId}:${pageNum}:${ownerName}`;
        const cached = cacheGet(seasonTrackCache, key, 5 * 60 * 1000);
        if (cached) return cached;
        const query = new URLSearchParams({
            mid: String(mid),
            season_id: String(seasonId),
            sort_reverse: 'false',
            page_num: String(pageNum),
            page_size: String(SEASON_PAGE_SIZE),
            web_location: '333.999',
        });
        const body = await requestJson(
            `${API_BASE}/x/polymer/web-space/seasons_archives_list?${query}`,
            { headers: { origin: 'https://www.bilibili.com' } },
        );
        const data = (body && body.data) || {};
        const meta = data.meta && typeof data.meta === 'object' ? data.meta : {};
        const pageInfo = data.page && typeof data.page === 'object' ? data.page : {};
        const archives = Array.isArray(data.archives) ? data.archives : [];
        const ownerMid = firstString(
            meta.mid !== undefined ? String(meta.mid) : '',
            String(mid),
        );
        const items = archives.map((raw) => itemFromAny({
            ...raw,
            ...(ownerName
                ? { owner: { mid: ownerMid, name: ownerName } }
                : (raw.mid ? {} : { mid: ownerMid })),
        }, 'season')).filter(Boolean);
        const total = Number(pageInfo.total || meta.total || 0) || 0;
        const pageSize = Number(pageInfo.page_size) || SEASON_PAGE_SIZE;
        const result = {
            items,
            rawCount: archives.length,
            total: total || items.length,
            page: pageNum,
            pageSize,
            hasMore: pageNum * pageSize < (total || 0),
            meta: {
                mid: ownerMid,
                seasonId: String(meta.season_id || seasonId),
                ownerName,
                title: decodeEntities(meta.title || meta.name || '').replace(/^合集[·:：]\s*/, ''),
                cover: normalizeHttps(meta.cover),
                description: decodeEntities(meta.description || ''),
            },
        };
        lruSet(seasonTrackCache, key, result, 100);
        return result;
    };

    const getSeasonTracks = async (mid, seasonId, limit, offset) => {
        const start = Math.max(0, Number(offset) || 0);
        const wanted = clamp(Number(limit) || 20, 1, 100);
        const startPage = Math.floor(start / SEASON_PAGE_SIZE) + 1;
        const skip = start - (startPage - 1) * SEASON_PAGE_SIZE;
        const pagesNeeded = Math.ceil((skip + wanted) / SEASON_PAGE_SIZE);
        const collected = [];
        let total = 0;
        let first = null;
        for (let index = 0; index < pagesNeeded; index += 1) {
            let page;
            try {
                page = await fetchSeasonArchivesPage(mid, seasonId, startPage + index);
            } catch (error) {
                if (index === 0) throw error;
                break;
            }
            if (!first) first = page;
            total = page.total || total;
            collected.push(...page.items);
            if (page.rawCount < page.pageSize) break;
        }
        const items = collected.slice(skip, skip + wanted);
        return {
            items,
            total: total || collected.length,
            hasMore: start + items.length < (total || collected.length),
            nextOffset: start + items.length,
            info: first,
        };
    };

    const fetchFavoriteTracksPage = async (mediaId, page) => {
        const key = `${mediaId}:${page}`;
        const cached = cacheGet(favTrackCache, key, 2 * 60 * 1000);
        if (cached) return cached;
        const body = await requestJson(
            `${API_BASE}/x/v3/fav/resource/list?media_id=${encodeURIComponent(mediaId)}&pn=${page}&ps=20&platform=web&order=mtime&type=0&tid=0`,
        );
        const data = (body && body.data) || {};
        const info = data.info || {};
        const medias = Array.isArray(data.medias) ? data.medias : [];
        const items = medias.map((media) => itemFromAny(media, 'favorite')).filter(Boolean);
        const result = {
            items,
            total: Number(info.media_count) || 0,
            title: decodeEntities(info.title || ''),
            cover: normalizeHttps(info.cover),
            intro: decodeEntities(info.intro || ''),
            creator: info.upper || null,
        };
        lruSet(favTrackCache, key, result, 100);
        return result;
    };

    const getFavoriteTracks = async (mediaId, limit, offset) => {
        const pageSize = 20;
        const startPage = Math.floor(Math.max(0, offset) / pageSize) + 1;
        const skip = Math.max(0, offset) - (startPage - 1) * pageSize;
        const wanted = clamp(Number(limit) || 20, 1, 100);
        const pagesNeeded = Math.ceil((skip + wanted) / pageSize);
        const collected = [];
        let total = 0;
        let first = null;
        for (let index = 0; index < pagesNeeded; index += 1) {
            let page;
            try {
                page = await fetchFavoriteTracksPage(mediaId, startPage + index);
            } catch (error) {
                if (index === 0) throw error;
                break;
            }
            if (!first) first = page;
            total = page.total || total;
            collected.push(...page.items);
            if (page.items.length < pageSize) break;
        }
        const items = collected.slice(skip, skip + wanted);
        return {
            items,
            total: total || collected.length,
            hasMore: (Number(offset) || 0) + items.length < (total || collected.length),
            nextOffset: (Number(offset) || 0) + items.length,
            info: first,
        };
    };

    const getUserPlaylists = async (userId, limit, offset) => {
        await ensureLoaded();
        const uid = String(userId || (state.user && state.user.id) || '');
        if (!uid) return { items: [], total: 0, hasMore: false, nextOffset: 0 };
        let folders;
        try {
            folders = await fetchFavoriteFolders(uid);
        } catch (error) {
            if (error.code === 'auth-required' || error.code === 'not-public') throw error;
            throw error;
        }
        const all = folders
            .filter((folder) => folder.mediaCount > 0 && folder.title && folder.title !== '该合集已失效')
            .map((folder) => collectionFromFolder(folder, uid));
        const start = Math.max(0, Number(offset) || 0);
        const count = clamp(Number(limit) || 50, 1, 100);
        const items = all.slice(start, start + count);
        return {
            items,
            total: all.length,
            hasMore: start + items.length < all.length,
            nextOffset: start + items.length,
        };
    };

    const getUserAlbums = async (userId, limit, offset) => {
        await ensureLoaded();
        const uid = String(userId || (state.user && state.user.id) || '');
        if (!uid) return { items: [], total: 0, hasMore: false, nextOffset: 0 };
        const folders = await fetchFavoriteFolders(uid);
        // Bilibili keeps deleted/blocked folders in the list with a
        // placeholder title and no songs; an album shelf full of those is
        // useless, so only real, non-empty folders become albums.
        const all = folders
            .filter((folder) => folder.mediaCount > 0 && folder.title && folder.title !== '该合集已失效')
            .map((folder) => albumFromFolder(folder, uid));
        const start = Math.max(0, Number(offset) || 0);
        const count = clamp(Number(limit) || 50, 1, 100);
        const items = all.slice(start, start + count);
        return {
            items,
            total: all.length,
            hasMore: start + items.length < all.length,
            nextOffset: start + items.length,
        };
    };

    const syntheticCollectionMeta = (id) => {
        const value = String(id || '');
        if (value === 'mix:daily') {
            return {
                id: value, type: 'playlist', name: '每日推荐',
                description: '根据最近的收听、收藏和偏好标签生成，每天更新。',
                trackCount: 30, isOwned: true,
            };
        }
        if (value === 'mix:familiar') {
            return {
                id: value, type: 'playlist', name: '熟悉的旋律',
                description: '从你常听的视频出发，找相似的音乐视频。',
                trackCount: 40, isOwned: true,
            };
        }
        if (value === 'mix:explore') {
            return {
                id: value, type: 'playlist', name: '探索新声',
                description: '音乐区热门与新作，换换口味。',
                trackCount: 40, isOwned: true,
            };
        }
        if (value === 'rank:music') {
            return {
                id: value, type: 'playlist', name: 'B站音乐区排行',
                description: '哔哩哔哩音乐区排行榜。',
                trackCount: 100, isOwned: true,
            };
        }
        if (value === 'history:recent') {
            return {
                id: value, type: 'playlist', name: '最近听过',
                description: '本模组记录的最近播放。',
                trackCount: state.history.length, isOwned: true,
            };
        }
        if (value.startsWith('tag:')) {
            const tag = decodeURIComponent(value.slice(4));
            return {
                id: value, type: 'playlist', name: `偏好 · ${tag}`,
                description: `按偏好标签「${tag}」搜索到的音乐视频。`,
                trackCount: 20, isOwned: true,
            };
        }
        return null;
    };

    const getSeasonDetail = async (id, collection) => {
        const parsed = parseSeasonId(id);
        if (!parsed) return null;
        const base = collection && typeof collection === 'object' && collection.id === id ? collection : {};
        const creator = base.creator || (Array.isArray(base.artists) ? base.artists[0] : null);
        const creatorName = creator && (creator.nickname || creator.name);
        if (creatorName) seasonOwnerNames.set(`${parsed.mid}:${parsed.seasonId}`, creatorName);
        let page = null;
        try {
            page = await fetchSeasonArchivesPage(parsed.mid, parsed.seasonId, 1);
        } catch {
            page = null;
        }
        const meta = page ? page.meta : {};
        const name = base.name || meta.title || '合集';
        const cover = base.coverUrl || meta.cover || '';
        const description = base.description || meta.description || '';
        return {
            ...base,
            id,
            type: base.type || 'playlist',
            name,
            ...(cover ? { coverUrl: cover } : {}),
            ...(description ? { description } : {}),
            ...(base.creator || !meta.ownerName
                ? {}
                : { creator: { id: meta.mid || parsed.mid, nickname: meta.ownerName } }),
            trackCount: Number(base.trackCount) || (page ? page.total : 0) || 0,
            isOwned: false,
        };
    };

    const getPlaylistDetail = async (id, collection) => {
        await ensureLoaded();
        const synthetic = syntheticCollectionMeta(id);
        if (synthetic) {
            try {
                const built = await buildCollectionItems(String(id));
                return { ...synthetic, trackCount: built.items.length };
            } catch {
                return synthetic;
            }
        }
        if (parseSeasonId(id)) return getSeasonDetail(id, collection);
        if (collection && typeof collection === 'object' && collection.id === id) {
            const parsed = parseFavoriteId(id);
            if (parsed) {
                try {
                    const page = await fetchFavoriteTracksPage(parsed.mediaId, 1);
                    return {
                        ...collection,
                        ...(page.title ? { name: page.title } : {}),
                        ...(page.cover ? { coverUrl: page.cover } : {}),
                        ...(page.intro ? { description: page.intro } : {}),
                        ...(page.total ? { trackCount: page.total } : {}),
                    };
                } catch {
                    return collection;
                }
            }
            return collection;
        }
        const parsed = parseFavoriteId(id);
        if (!parsed) return null;
        try {
            const page = await fetchFavoriteTracksPage(parsed.mediaId, 1);
            return {
                id,
                type: 'playlist',
                name: page.title || '哔哩哔哩收藏夹',
                ...(page.cover ? { coverUrl: page.cover } : {}),
                ...(page.intro ? { description: page.intro } : {}),
                trackCount: page.total || 0,
                isOwned: parsed.kind === 'created',
            };
        } catch {
            return null;
        }
    };

    const getPlaylistTracks = async (id, limit, offset) => {
        await ensureLoaded();
        const start = Math.max(0, Number(offset) || 0);
        const count = clamp(Number(limit) || 20, 1, 100);
        const season = parseSeasonId(id);
        if (season) {
            const page = await getSeasonTracks(season.mid, season.seasonId, count, start);
            return {
                items: await songsFromItems(page.items, { comments: true }),
                ...(page.total ? { total: page.total } : {}),
                hasMore: page.hasMore,
                nextOffset: page.nextOffset,
            };
        }
        const parsed = parseFavoriteId(id);
        if (!parsed) {
            if (!syntheticCollectionMeta(id)) return { items: [], hasMore: false, nextOffset: start };
            const built = await buildCollectionItems(String(id));
            const items = built.items.slice(start, start + count);
            return {
                items: await songsFromItems(items, { comments: true }),
                total: built.items.length,
                hasMore: start + items.length < built.items.length,
                nextOffset: start + items.length,
            };
        }
        const page = await getFavoriteTracks(parsed.mediaId, count, start);
        return {
            items: await songsFromItems(page.items, { comments: true }),
            ...(page.total ? { total: page.total } : {}),
            hasMore: page.hasMore,
            nextOffset: page.nextOffset,
        };
    };

    // ---- favorite folders as albums -----------------------------------

    const getAlbumDetail = async (id, collection) => {
        if (!parseFavoriteId(id) && !parseSeasonId(id)) return null;
        const detail = await getPlaylistDetail(id, collection);
        if (!detail) return null;
        return { ...detail, type: 'album', isLiked: true };
    };

    const getAlbumTracks = async (id, limit, offset) => {
        if (!parseFavoriteId(id) && !parseSeasonId(id)) {
            return { items: [], hasMore: false, nextOffset: Math.max(0, Number(offset) || 0) };
        }
        return getPlaylistTracks(id, limit, offset);
    };

    // ---- recommendation engine ----------------------------------------

    const historyItem = (record) => {
        const rawTitle = record.rawTitle || record.title || record.bvid;
        // A name that came from the uploader's comment cannot be rebuilt from
        // the title alone; keep the label recorded at play time.
        const fromComment = record.titleSource === 'commentLabel' || record.titleSource === 'commentQuote';
        const recognized = state.config.recognizeSongTitle
            ? (fromComment ? { title: record.title } : recognizeSongTitle(rawTitle, '', { artist: record.artist }))
            : null;
        return {
            bvid: record.bvid,
            aid: record.aid || '',
            mid: record.mid || '',
            title: recognized ? recognized.title : rawTitle,
            artist: record.artist || '哔哩哔哩',
            cover: record.cover || '',
            durationSec: Number(record.durationSec) || 0,
            tname: record.tname || '',
            tags: Array.isArray(record.tags) ? record.tags : [],
            desc: '',
            pubdate: Number(record.pubdate) || 0,
            sourceTag: 'history',
        };
    };

    const recordPlay = (song, resolved) => {
        try {
            const data = resolved || null;
            const bvid = parseBvid((data && data.bvid) || (song && song.data && song.data.bvid) || (song && song.id));
            if (!bvid) return;
            const previous = state.history[0];
            if (previous && previous.bvid === bvid && now() - Number(previous.ts || 0) < 45 * 1000) return;
            const artists = song && Array.isArray(song.artists) ? song.artists : [];
            const tags = splitTags((data && data.tags) || (song && song.data && song.data.tags) || []);
            const record = {
                bvid,
                aid: (data && data.aid) || (song && song.data && song.data.aid) || '',
                mid: (data && data.mid) || (song && song.data && song.data.mid) || (artists[0] && artists[0].id) || '',
                title: (song && song.title) || (data && data.title) || bvid,
                rawTitle: (song && song.data && song.data.rawTitle) || '',
                titleSource: (song && song.data && song.data.titleSource) || '',
                artist: (artists[0] && artists[0].name) || (data && data.artist) || '哔哩哔哩',
                cover: (song && song.coverUrl) || (data && data.cover) || '',
                durationSec: Math.round(Number(data && data.durationSec) || (song && song.durationMs ? song.durationMs / 1000 : 0) || 0),
                tname: (song && song.album && song.album.name) || (data && data.tname) || '',
                tags,
                pubdate: Number(data && data.pubdate) || Number(song && song.data && song.data.pubdate) || 0,
                ts: now(),
            };
            state.history = [record, ...state.history.filter((entry) => entry.bvid !== bvid)].slice(0, 300);
            scheduleSave();
        } catch {
            // History is best-effort.
        }
    };

    const historySeeds = (count = 3) => {
        const seeds = [];
        const seen = new Set();
        for (const entry of state.history) {
            if (!entry || !entry.bvid || seen.has(entry.bvid)) continue;
            seen.add(entry.bvid);
            seeds.push(entry.bvid);
            if (seeds.length >= count) break;
        }
        return seeds;
    };

    const fetchRelated = async (bvid) => {
        const cached = cacheGet(relatedCache, bvid, 10 * 60 * 1000);
        if (cached) return cached;
        const body = await requestJson(`${API_BASE}/x/web-interface/archive/related?bvid=${encodeURIComponent(bvid)}`);
        const list = Array.isArray(body && body.data) ? body.data : [];
        const items = list.map((entry) => itemFromAny(entry, 'related')).filter(Boolean);
        lruSet(relatedCache, bvid, items, 200);
        return items;
    };

    const fetchMusicRanking = async () => {
        const cached = cacheGet(rankingCache, 'music', 10 * 60 * 1000);
        if (cached) return cached;
        const body = await requestJson(`${API_BASE}/x/web-interface/ranking/v2?rid=3&type=all`);
        const list = Array.isArray(body && body.data && body.data.list) ? body.data.list : [];
        const items = list.map((entry) => itemFromAny(entry, 'ranking')).filter(Boolean);
        lruSet(rankingCache, 'music', items, 5);
        return items;
    };

    const fetchMusicNew = async (pages = 2) => {
        const cached = cacheGet(newListCache, 'music', 10 * 60 * 1000);
        if (cached) return cached;
        const items = [];
        for (let page = 1; page <= pages; page += 1) {
            try {
                const body = await requestJson(`${API_BASE}/x/web-interface/newlist?rid=3&pn=${page}&ps=20`);
                const list = (body && body.data && (body.data.archives || body.data.list)) || [];
                items.push(...list.map((entry) => itemFromAny(entry, 'new')).filter(Boolean));
            } catch (error) {
                if (page === 1) throw error;
                break;
            }
        }
        lruSet(newListCache, 'music', items, 5);
        return items;
    };

    const fetchHomeFeed = async () => {
        if (!state.config.useBiliFeed || !state.user) return [];
        const cached = cacheGet(rcmdCache, 'home', 5 * 60 * 1000);
        if (cached) return cached;
        try {
            const query = await signedQuery({
                ps: 30,
                fresh_type: 4,
                feed_version: 'V8',
                homepage_ver: 1,
                plat: 1,
            });
            const body = await requestJson(`${API_BASE}/x/web-interface/wbi/index/top/feed/rcmd?${query}`);
            const list = (body && body.data && body.data.item) || [];
            const items = list.map((entry) => itemFromAny(entry, 'rcmd')).filter(Boolean);
            lruSet(rcmdCache, 'home', items, 5);
            return items;
        } catch (error) {
            api.log.warn(`[Bilibili] home feed unavailable: ${error.message}`);
            lruSet(rcmdCache, 'home', [], 5);
            return [];
        }
    };

    const fetchTagCandidates = async (tag) => {
        const key = String(tag).toLowerCase();
        const cached = cacheGet(searchCache, `tag:${key}`, 10 * 60 * 1000);
        if (cached) return cached;
        try {
            const result = await searchVideos(`${tag} 音乐`, 20, 0, 'click');
            const items = result.items;
            lruSet(searchCache, `tag:${key}`, items, 200);
            return items;
        } catch (error) {
            api.log.warn(`[Bilibili] tag search "${tag}" failed: ${error.message}`);
            return [];
        }
    };

    const favoriteSeedCache = { at: 0, items: [], seeds: [] };
    const fetchFavoriteSeeds = async () => {
        if (!state.user) return { items: [], seeds: [] };
        if (now() - favoriteSeedCache.at < 10 * 60 * 1000) return favoriteSeedCache;
        try {
            const folders = await fetchFavoriteFolders(state.user.id);
            const folder = folders.find((entry) => entry.kind === 'created' && entry.mediaCount > 0);
            if (!folder) {
                favoriteSeedCache.at = now();
                favoriteSeedCache.items = [];
                favoriteSeedCache.seeds = [];
                return favoriteSeedCache;
            }
            const page = await fetchFavoriteTracksPage(folder.id, 1);
            favoriteSeedCache.at = now();
            favoriteSeedCache.items = page.items.slice(0, 20);
            favoriteSeedCache.seeds = page.items.slice(0, 3).map((item) => item.bvid);
            return favoriteSeedCache;
        } catch {
            favoriteSeedCache.at = now();
            favoriteSeedCache.items = [];
            favoriteSeedCache.seeds = [];
            return favoriteSeedCache;
        }
    };

    const isMusicish = (item) => {
        const text = `${item.title || ''} ${item.tname || ''} ${(item.tags || []).join(' ')}`.toLowerCase();
        return MUSIC_HINTS.some((hint) => text.includes(hint));
    };

    const authorAffinity = () => {
        const counts = new Map();
        for (const entry of state.history.slice(0, 120)) {
            if (!entry.artist) continue;
            counts.set(entry.artist, (counts.get(entry.artist) || 0) + 1);
        }
        return counts;
    };

    const scoreCandidate = (item, preferences, mode, affinity) => {
        const tags = splitTags(item.tags || []);
        const text = `${item.title || ''} ${tags.join(' ')} ${item.tname || ''}`.toLowerCase();
        let score = Number(item.baseScore) || 0;
        for (const tag of preferences) {
            if (tags.some((candidate) => candidate.toLowerCase() === String(tag).toLowerCase())) score += 26;
            else if (text.includes(String(tag).toLowerCase())) score += 14;
        }
        if (item.artist && affinity.get(item.artist)) score += Math.min(30, affinity.get(item.artist) * 8);
        if (item.durationSec > 0) {
            if (item.durationSec < 45) score -= 20;
            if (item.durationSec > 60 * 60 * 2) score -= 15;
        }
        if (item.pubdate) {
            const ageDays = (now() / 1000 - item.pubdate) / 86400;
            if (ageDays >= 0 && ageDays < 7) score += 12;
            else if (ageDays >= 0 && ageDays < 30) score += 6;
        }
        const sourceWeight = item.sourceTag === 'related'
            ? 1
            : item.sourceTag === 'favorite'
                ? 0.9
                : item.sourceTag === 'tag'
                    ? 0.95
                    : item.sourceTag === 'rcmd'
                        ? 0.8
                        : item.sourceTag === 'ranking'
                            ? 0.7
                            : item.sourceTag === 'new'
                                ? 0.6
                                : 0.5;
        let modeWeight = 1;
        if (mode === 'familiar') modeWeight = item.sourceTag === 'related' || item.sourceTag === 'favorite' || item.sourceTag === 'history' ? 1.35 : 0.6;
        if (mode === 'explore') modeWeight = item.sourceTag === 'ranking' || item.sourceTag === 'new' || item.sourceTag === 'rcmd' ? 1.4 : 0.7;
        score *= sourceWeight * modeWeight;
        // Deterministic jitter makes the order stable within a day but not identical across sources.
        const seed = crypto.createHash('md5').update(`${item.bvid}|${localDateKey()}`).digest()[0] / 255;
        return score + seed * 6;
    };

    const excludeRecent = (items, count = 30) => {
        const recent = new Set(state.history.slice(0, count).map((entry) => entry.bvid));
        return items.filter((item) => !recent.has(item.bvid) && !state.dislikes.has(`bv:${item.bvid}`));
    };

    const diversityFilter = (items, limit) => {
        const out = [];
        const byAuthor = new Map();
        for (const item of items) {
            if (out.length >= limit) break;
            const author = item.artist || '?';
            const count = byAuthor.get(author) || 0;
            if (count >= 3) continue;
            byAuthor.set(author, count + 1);
            out.push(item);
        }
        return out;
    };

    const collectCandidates = async ({ mode, count, fresh = false }) => {
        await ensureLoaded();
        const preferences = state.config.recTags;
        const affinity = authorAffinity();
        const candidates = new Map();
        const add = (items, sourceTag, baseScore) => {
            for (const item of items || []) {
                if (!item || !item.bvid) continue;
                const existing = candidates.get(item.bvid);
                if (existing) {
                    existing.baseScore = Math.max(existing.baseScore || 0, baseScore);
                    for (const tag of item.tags || []) {
                        if (!existing.tags.includes(tag)) existing.tags.push(tag);
                    }
                    continue;
                }
                candidates.set(item.bvid, { ...item, sourceTag, baseScore });
            }
        };

        const ownSeeds = new Set();
        for (const entry of state.history.slice(0, 12)) {
            if (entry && entry.bvid) ownSeeds.add(entry.bvid);
        }

        const favoriteSeeds = await fetchFavoriteSeeds().catch(() => ({ items: [], seeds: [] }));
        const relatedSeeds = [...historySeeds(3), ...(favoriteSeeds.seeds || []).slice(0, 2)];
        const relatedResults = await Promise.all(
            [...new Set(relatedSeeds)].slice(0, 4).map(async (bvid) => {
                try {
                    return await fetchRelated(bvid);
                } catch {
                    return [];
                }
            }),
        );
        relatedResults.forEach((items) => add(items, 'related', 110));
        add(favoriteSeeds.items || [], 'favorite', 90);

        if (preferences.length > 0) {
            const tagResults = await Promise.all(preferences.slice(0, 3).map(fetchTagCandidates));
            tagResults.forEach((items) => add(items, 'tag', 100));
        }

        const [ranking, newItems, homeFeed] = await Promise.all([
            fetchMusicRanking().catch(() => []),
            fetchMusicNew(2).catch(() => []),
            fetchHomeFeed().catch(() => []),
        ]);
        add(ranking, 'ranking', 72);
        add(newItems, 'new', 62);
        add(homeFeed.filter(isMusicish), 'rcmd', 82);

        // If the user has no history at all, search a few broad music queries so the
        // very first recommendation screen has something to show.
        if (candidates.size === 0 && preferences.length === 0) {
            const fallback = await Promise.all(
                ['华语流行 音乐', '纯音乐', 'B站 音乐 MV'].map((query) => searchVideos(query, 20, 0, 'click').catch(() => ({ items: [] }))),
            );
            fallback.forEach((result) => add(result.items, 'tag', 90));
        }

        const scored = [];
        for (const item of candidates.values()) {
            if (state.dislikes.has(`bv:${item.bvid}`)) continue;
            const value = { ...item, score: scoreCandidate(item, preferences, mode, affinity) };
            if (fresh && ownSeeds.has(item.bvid)) value.score -= 25;
            scored.push(value);
        }
        scored.sort((a, b) => b.score - a.score);
        const filtered = fresh ? excludeRecent(scored, 30) : scored;
        const pool = filtered.length > 0 ? filtered : scored;
        return diversityFilter(pool, count);
    };

    const buildDaily = async (force = false) => {
        await ensureLoaded();
        const date = localDateKey();
        if (!force && state.daily && state.daily.date === date && Array.isArray(state.daily.items) && state.daily.items.length > 0) {
            return state.daily.items;
        }
        let items = await collectCandidates({ mode: state.config.recTaste, count: 30, fresh: true }).catch(() => []);
        if (items.length === 0) {
            const [ranking, newItems] = await Promise.all([
                fetchMusicRanking().catch(() => []),
                fetchMusicNew(1).catch(() => []),
            ]);
            items = diversityFilter([...ranking, ...newItems], 30);
        }
        state.daily = { date, items, builtAt: now() };
        scheduleSave();
        return items;
    };

    const collectionCacheValue = async (id) => {
        const hit = collectionCache.get(id);
        if (hit && now() - hit.at < 10 * 60 * 1000) return hit.value;
        return null;
    };

    const buildCollectionItems = async (id) => {
        const cached = await collectionCacheValue(id);
        if (cached) return cached;
        let items = [];
        if (id === 'mix:daily') {
            items = await buildDaily(false);
        } else if (id === 'mix:familiar') {
            items = await collectCandidates({ mode: 'familiar', count: 40, fresh: false }).catch(() => []);
        } else if (id === 'mix:explore') {
            items = await collectCandidates({ mode: 'explore', count: 40, fresh: true }).catch(() => []);
        } else if (id === 'rank:music') {
            items = await fetchMusicRanking().catch(() => []);
        } else if (id === 'history:recent') {
            items = state.history.map(historyItem);
        } else if (id.startsWith('tag:')) {
            const tag = decodeURIComponent(id.slice(4));
            items = await fetchTagCandidates(tag);
        }
        const result = { at: now(), items };
        lruSet(collectionCache, id, result, 40);
        return result;
    };

    const recommendedCollections = async (limit = 6) => {
        await ensureLoaded();
        const dailyItems = await buildDaily(false).catch(() => []);
        const collections = [];
        const coverOf = (items) => (items && items[0] && items[0].cover) || '';
        collections.push({
            id: 'mix:daily',
            type: 'playlist',
            name: '每日推荐',
            description: '根据最近的收听、收藏和偏好标签生成，每天更新。',
            ...(coverOf(dailyItems) ? { coverUrl: coverOf(dailyItems) } : {}),
            trackCount: dailyItems.length,
            isOwned: true,
        });
        collections.push({
            id: 'mix:familiar',
            type: 'playlist',
            name: '熟悉的旋律',
            description: '从你常听的视频出发，找相似的音乐视频。',
            trackCount: 40,
            isOwned: true,
        });
        collections.push({
            id: 'mix:explore',
            type: 'playlist',
            name: '探索新声',
            description: '音乐区热门与新作，换换口味。',
            trackCount: 40,
            isOwned: true,
        });
        collections.push({
            id: 'rank:music',
            type: 'playlist',
            name: 'B站音乐区排行',
            description: '哔哩哔哩音乐区排行榜。',
            trackCount: 100,
            isOwned: true,
        });
        for (const tag of state.config.recTags.slice(0, 3)) {
            collections.push({
                id: `tag:${encodeURIComponent(tag)}`,
                type: 'playlist',
                name: `偏好 · ${tag}`,
                description: `按偏好标签「${tag}」搜索到的音乐视频。`,
                trackCount: 20,
                isOwned: true,
            });
        }
        if (state.history.length > 0) {
            collections.push({
                id: 'history:recent',
                type: 'playlist',
                name: '最近听过',
                description: '本模组记录的最近播放。',
                ...(coverOf(state.history.map(historyItem)) ? { coverUrl: coverOf(state.history.map(historyItem)) } : {}),
                trackCount: state.history.length,
                isOwned: true,
            });
        }
        return collections.slice(0, clamp(Number(limit) || 6, 1, 12));
    };

    const getDailySongs = async (refresh = false) => {
        const items = await buildDaily(refresh === true);
        return items.map(songFromItem);
    };

    const getPersonalFm = async () => {
        await ensureLoaded();
        if (fmQueue.length < 5) {
            const items = await collectCandidates({ mode: state.config.recTaste, count: 30, fresh: true }).catch(() => []);
            for (const item of items) {
                if (fmSeen.has(item.bvid)) continue;
                fmSeen.add(item.bvid);
                fmQueue.push(item);
            }
            if (fmSeen.size > 300) fmSeen = new Set([...fmSeen].slice(-200));
        }
        if (fmQueue.length === 0) {
            const items = await buildDaily(false).catch(() => []);
            fmQueue.push(...items);
        }
        const take = fmQueue.splice(0, 10);
        return take.map(songFromItem);
    };

    const dislikeSong = async (id) => {
        await ensureLoaded();
        const bvid = parseBvid(id);
        if (!bvid) return { removed: false };
        state.dislikes.add(`bv:${bvid}`);
        state.history = state.history.filter((entry) => entry.bvid !== bvid);
        fmQueue = fmQueue.filter((item) => item.bvid !== bvid);
        if (state.daily && Array.isArray(state.daily.items)) {
            state.daily.items = state.daily.items.filter((item) => item.bvid !== bvid);
        }
        scheduleSave();
        return { removed: true };
    };

    const getExploreFeed = async (cursor, listened) => {
        await ensureLoaded();
        if (Array.isArray(listened)) {
            for (const song of listened.slice(0, 20)) {
                if (song && song.id) recordPlay(song, null);
            }
        }
        const sections = [];
        const [dailyItems, ranking, newItems, homeFeed] = await Promise.all([
            buildDaily(false).catch(() => []),
            fetchMusicRanking().catch(() => []),
            fetchMusicNew(2).catch(() => []),
            fetchHomeFeed().catch(() => []),
        ]);
        const historyItems = state.history.slice(0, 20).map(historyItem);
        if (historyItems.length > 0) {
            sections.push({
                id: 'continue',
                title: '继续听',
                items: historyItems.slice(0, 12).map((item) => ({ kind: 'song', song: songFromItem(item) })),
            });
        }
        if (dailyItems.length > 0) {
            sections.push({
                id: 'daily',
                title: '每日推荐',
                items: dailyItems.slice(0, 12).map((item) => ({ kind: 'song', song: songFromItem(item) })),
            });
        }
        if (ranking.length > 0) {
            sections.push({
                id: 'ranking',
                title: 'B站音乐区排行',
                items: ranking.slice(0, 12).map((item) => ({ kind: 'song', song: songFromItem(item) })),
            });
        }
        const collections = await recommendedCollections(6).catch(() => []);
        if (collections.length > 0) {
            sections.push({
                id: 'collections',
                title: '为你准备的歌单',
                items: collections.map((collection) => ({ kind: 'collection', collection })),
            });
        }
        if (newItems.length > 0) {
            sections.push({
                id: 'new',
                title: '音乐区新作',
                items: newItems.slice(0, 12).map((item) => ({ kind: 'song', song: songFromItem(item) })),
            });
        }
        const seen = new Set();
        for (const section of sections) {
            for (const entry of section.items) {
                if (entry.kind === 'song' && entry.song && entry.song.data && entry.song.data.bvid) {
                    seen.add(entry.song.data.bvid);
                }
            }
        }
        const exploreItems = homeFeed.filter((item) => isMusicish(item) && !seen.has(item.bvid));
        if (exploreItems.length > 0) {
            sections.push({
                id: 'explore',
                title: '探索更多音乐',
                items: exploreItems.slice(0, 12).map((item) => ({ kind: 'song', song: songFromItem(item) })),
            });
        }
        return { sections, refreshReadsAnew: true };
    };

    const rebuildRecommendations = async () => {
        state.daily = null;
        collectionCache.clear();
        relatedCache.clear();
        rankingCache.clear();
        newListCache.clear();
        rcmdCache.clear();
        searchCache.clear();
        searchStreams.clear();
        favoriteSeedCache.at = 0;
        fmQueue = [];
        fmSeen = new Set();
        try {
            await api.storage.delete(STORAGE.daily);
        } catch {
            // ignore
        }
        return true;
    };

    const clearHistory = async () => {
        state.history = [];
        state.daily = null;
        fmQueue = [];
        fmSeen = new Set();
        scheduleSave();
        return true;
    };

    // ---- RPC -----------------------------------------------------------

    const handle = (name, handler) => {
        api.rpc.handle(name, async (...args) => {
            await ensureLoaded();
            try {
                const data = await handler(...args);
                return toEnvelope(data);
            } catch (error) {
                if (!(error instanceof BiliError)) {
                    api.log.warn(`[Bilibili] ${name} failed: ${error && error.message ? error.message : error}`);
                }
                return toFailure(error);
            }
        });
    };

    handle('configure', async (patch) => {
        applyConfig(patch);
        scheduleSave();
        return true;
    });

    handle('searchSongs', async (params) => {
        const query = params && typeof params.query === 'string' ? params.query : '';
        const limit = clamp(Number(params && params.limit) || 20, 1, 50);
        const offset = Math.max(0, Number(params && params.offset) || 0);
        const result = await searchVideos(query, limit, offset, params && params.order);
        return {
            items: result.items.map(songFromItem),
            ...(result.total !== undefined ? { total: result.total } : {}),
            hasMore: result.hasMore,
            nextOffset: result.nextOffset,
        };
    });

    handle('getSong', async (id) => {
        await ensureLoaded();
        const bvid = parseBvid(String(id || ''));
        if (!bvid) return null;
        // Always rebuild from the raw view. The stored song object would
        // keep a title recognized under an older setting (for example the
        // original video title cached before the switch was turned on).
        const cached = cacheGet(viewCache, bvid, 10 * 60 * 1000);
        if (cached) return songFromItemWithComment(cached);
        try {
            return songFromItemWithComment(await getView(bvid));
        } catch {
            const fallback = cacheGet(viewCache, bvid, 10 * 60 * 1000);
            return fallback ? songFromItemWithComment(fallback) : null;
        }
    });

    handle('getSongs', async (ids) => {
        await ensureLoaded();
        const list = Array.isArray(ids) ? ids.slice(0, SONGS_PER_REQUEST) : [];
        const output = [];
        for (let index = 0; index < list.length; index += 4) {
            const chunk = list.slice(index, index + 4);
            const values = await Promise.all(chunk.map(async (id) => {
                const bvid = parseBvid(String(id || ''));
                if (!bvid) return null;
                const cached = cacheGet(viewCache, bvid, 10 * 60 * 1000);
                if (cached) return songFromItemWithComment(cached);
                try {
                    return songFromItemWithComment(await getView(bvid));
                } catch {
                    const fallback = cacheGet(viewCache, bvid, 10 * 60 * 1000);
                    return fallback ? songFromItemWithComment(fallback) : null;
                }
            }));
            output.push(...values);
        }
        return output;
    });

    handle('getAudioSource', async (song, quality) => getAudioSource(song, quality));
    handle('getVideoSource', async (song) => getVideoSource(song));
    handle('getLyrics', async (song) => getLyrics(song));

    handle('getLoginStatus', async () => getLoginStatus(false));
    handle('startLogin', async (methodId) => startLogin(methodId));
    handle('openLoginPage', async (key) => {
        await openLoginWindow(String(key));
        return true;
    });
    handle('checkLogin', async (key) => checkLogin(String(key)));
    handle('cancelLogin', async (key) => {
        await cancelLogin(String(key));
        return true;
    });
    handle('logout', async () => {
        await logout();
        return true;
    });
    handle('loginWithCookie', async (raw) => loginWithCookie(raw));

    handle('getUserPlaylists', async (userId, limit, offset) => getUserPlaylists(userId, limit, offset));
    handle('getUserAlbums', async (userId, limit, offset) => getUserAlbums(userId, limit, offset));
    handle('getPlaylistDetail', async (id, collection) => getPlaylistDetail(id, collection));
    handle('getPlaylistTracks', async (id, limit, offset) => getPlaylistTracks(id, limit, offset));
    handle('getAlbumDetail', async (id, collection) => getAlbumDetail(id, collection));
    handle('getAlbumTracks', async (id, limit, offset) => getAlbumTracks(id, limit, offset));
    handle('refreshFavorites', async () => {
        favFolderCache.clear();
        favTrackCache.clear();
        seasonTrackCache.clear();
        seasonOwnerNames.clear();
        favoriteSeedCache.at = 0;
        return true;
    });

    handle('getDailySongs', async (refresh) => getDailySongs(refresh));
    handle('getPersonalFm', async () => getPersonalFm());
    handle('getRecommendedCollections', async (limit) => recommendedCollections(limit));
    handle('dislikeSong', async (id) => dislikeSong(id));
    handle('getExploreFeed', async (cursor, listened) => getExploreFeed(cursor, listened));
    handle('rebuildRecommendations', async () => rebuildRecommendations());
    handle('clearHistory', async () => clearHistory());

    handle('diagnostics', async () => ({
        signedIn: Boolean(state.user),
        user: state.user ? { id: state.user.id, nickname: state.user.nickname } : null,
        history: state.history.length,
        dailyDate: state.daily ? state.daily.date : null,
        hasWbiKeys: Boolean(state.wbiKeys),
        mvQuality: state.config.mvQuality,
        recTaste: state.config.recTaste,
        recognizeSongTitle: state.config.recognizeSongTitle,
    }));

    // ---- lifecycle -----------------------------------------------------

    const flushState = () => {
        if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
        }
        return saveState();
    };

    const disposeBeforeUnload = typeof api.onBeforeUnload === 'function'
        ? api.onBeforeUnload(flushState)
        : () => undefined;
    const disposeOnQuit = typeof api.onBeforeQuit === 'function'
        ? api.onBeforeQuit(flushState)
        : () => undefined;

    ensureLoaded().catch(() => undefined);

    return () => {
        try {
            disposeBeforeUnload();
            disposeOnQuit();
        } catch {
            // ignore
        }
        closeLoginWindow();
        try {
            proxyServer.close();
            if (typeof proxyServer.closeAllConnections === 'function') proxyServer.closeAllConnections();
        } catch {
            // ignore
        }
        if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
        }
    };
};

// Kept on the exported activate function so the title model can be tested
// without booting Electron (see _ref/test-bilibili/title-model.cjs).
module.exports.recognizeSongTitle = recognizeSongTitle;
module.exports.TITLE_MODEL = TITLE_MODEL;
