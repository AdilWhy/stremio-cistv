'use strict';

/**
 * Loads and parses CIS TV channels from public M3U playlists.
 *
 * Primary source: aidoseg/qazaqiptv — a curated Kazakhstan playlist with logos
 * and category groups. Additional sources merge in more Kazakh channels and a
 * whitelist of popular Russian-language channels.
 *
 * Parsed channels are cached in memory for CACHE_TTL_MS so we don't refetch on
 * every Stremio request. A channel id is derived from its name (stable slug)
 * so meta/stream handlers can look the channel back up.
 */

// Popular Russian-language channels, whitelisted by stable tvg-id base (the
// part before "@"). Names in playlists drift, tvg-ids rarely do.
const RU_WHITELIST = new Set([
  'ChannelOne', // Первый канал
  'Russia1', // Россия 1
  'Russia24', // Россия 24
  'NTV', // НТВ
  'TNT', // ТНТ
  'STS', // СТС
  'RENTV', // РЕН ТВ
  'Channel5', // Пятый канал
  'TVCentr', // ТВ Центр
  'Zvezda', // Звезда
  'Carousel', // Карусель
  'Che', // Че!
  'Friday', // Пятница!
  'TV3', // ТВ-3
  'MuzTV', // Муз-ТВ
  '2x2', // 2x2
  'Mir', // Мир
]);

// "ChannelOne.ru@HD" -> "ChannelOne"; "2x2.ru" -> "2x2"; "Mir" -> "Mir"
const tvgIdBase = (tvgId) =>
  (tvgId || '').split('@')[0].replace(/\.[a-z]{2,3}$/i, '');

/**
 * Channel sources, merged in order. The first source to define a given channel
 * (by name slug) wins, so curated KZ entries keep their nice logos/groups while
 * later sources only contribute channels not already present.
 *
 * - filter:    optional predicate to keep only some channels from a source
 * - group:     optional override of the catalog category for kept channels
 */
const SOURCES = [
  {
    name: 'qazaqiptv',
    url: 'https://aidoseg.github.io/qazaqiptv/playlist.m3u8',
  },
  {
    name: 'iptv-org-kz',
    url: 'https://iptv-org.github.io/iptv/countries/kz.m3u',
  },
  {
    name: 'ru-popular',
    url: 'https://iptv-org.github.io/iptv/countries/ru.m3u',
    group: 'Россия',
    filter: (ch) => RU_WHITELIST.has(tvgIdBase(ch.tvgId)),
    dedupByTvgId: true, // keep a single feed per channel, not every +N timeshift
  },
];

const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const FETCH_TIMEOUT_MS = 15000;

const ID_PREFIX = 'cistv_';

let cache = {
  at: 0,
  channels: [],
  byId: new Map(),
};

/**
 * Strip noisy qualifiers playlists append to channel names, e.g.
 * "Channel One HD (720p)" -> "Channel One HD", "Мир (1080p) [Not 24/7]" -> "Мир".
 */
function cleanName(name) {
  return name
    .replace(/\s*\((?:\d+[pi]|[^)]*\b(?:Not 24\/7|Geo-blocked)[^)]*)\)/gi, '')
    .replace(/\s*\[[^\]]*\]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function slugify(name) {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // strip diacritics
    .replace(/[^a-z0-9Ѐ-ӿ]+/gi, '-') // keep latin/cyrillic/digits
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

function parseAttrs(line) {
  const attrs = {};
  const re = /([a-zA-Z0-9-]+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(line)) !== null) {
    attrs[m[1].toLowerCase()] = m[2];
  }
  return attrs;
}

/**
 * Parse an M3U/M3U8 playlist string into channel objects.
 */
function parseM3U(text, sourceName) {
  const lines = text.split(/\r?\n/);
  const channels = [];
  let pending = null;

  for (let raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith('#EXTINF')) {
      const attrs = parseAttrs(line);
      // Channel display name is everything after the last comma.
      // The title follows the first comma that is OUTSIDE a quoted attribute
      // value — attribute values (e.g. a User-Agent) may contain commas.
      let inQuote = false;
      let sepIdx = -1;
      for (let i = '#EXTINF'.length; i < line.length; i++) {
        const c = line[i];
        if (c === '"') inQuote = !inQuote;
        else if (c === ',' && !inQuote) {
          sepIdx = i;
          break;
        }
      }
      const rawName = sepIdx >= 0 ? line.slice(sepIdx + 1).trim() : 'Unknown';
      const name = cleanName(rawName) || rawName;
      pending = {
        name,
        logo: attrs['tvg-logo'] || '',
        group: attrs['group-title'] || 'TV',
        tvgId: attrs['tvg-id'] || '',
        headers: {},
      };
    } else if (line.startsWith('#EXTVLCOPT')) {
      // e.g. #EXTVLCOPT:http-user-agent=Mozilla/5.0
      if (!pending) continue;
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const key = line.slice('#EXTVLCOPT:'.length, eq).trim().toLowerCase();
      const val = line.slice(eq + 1).trim();
      if (key === 'http-user-agent') pending.headers['User-Agent'] = val;
      if (key === 'http-referrer' || key === 'http-referer') pending.headers['Referer'] = val;
    } else if (line.startsWith('#EXTHTTP')) {
      // #EXTHTTP:{"User-Agent":"...","Referer":"..."}
      if (!pending) continue;
      try {
        const obj = JSON.parse(line.slice('#EXTHTTP:'.length).trim());
        Object.assign(pending.headers, obj);
      } catch (_) {
        /* ignore malformed header line */
      }
    } else if (line.startsWith('#')) {
      // other directives (#EXTM3U, comments) — ignore
      continue;
    } else {
      // This is a URL line; complete the pending channel.
      if (!pending) continue;
      const url = line;
      if (!/^https?:\/\//i.test(url)) {
        pending = null;
        continue;
      }
      channels.push({ ...pending, url, source: sourceName });
      pending = null;
    }
  }

  return channels;
}

async function fetchText(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (StremioCISTV)' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Deduplicate channels by id, assigning stable ids and merging duplicates by
 * name (first source wins for the stream URL).
 */
function buildIndex(rawChannels) {
  const byId = new Map();
  const channels = [];
  const seenNames = new Set();

  for (const ch of rawChannels) {
    const slug = slugify(ch.name) || slugify(ch.tvgId) || `ch-${channels.length}`;
    const nameKey = slug;
    if (seenNames.has(nameKey)) continue; // skip duplicate channel name
    seenNames.add(nameKey);

    const id = ID_PREFIX + slug;
    const channel = { id, ...ch };
    byId.set(id, channel);
    channels.push(channel);
  }

  return { byId, channels };
}

/**
 * Returns the cached channel list, refreshing from the network when stale.
 * Tries each source in order until one yields channels.
 */
async function getChannels(force = false) {
  const now = Date.now();
  if (!force && cache.channels.length && now - cache.at < CACHE_TTL_MS) {
    return cache;
  }

  // Merge every source; later sources only add channels not already present
  // (dedup happens in buildIndex). A failed source is skipped, not fatal.
  let raw = [];
  for (const src of SOURCES) {
    try {
      const text = await fetchText(src.url);
      let parsed = parseM3U(text, src.name);
      if (src.filter) parsed = parsed.filter(src.filter);
      if (src.dedupByTvgId) {
        const seen = new Set();
        parsed = parsed.filter((c) => {
          const b = tvgIdBase(c.tvgId);
          if (seen.has(b)) return false;
          seen.add(b);
          return true;
        });
      }
      if (src.group) parsed = parsed.map((c) => ({ ...c, group: src.group }));
      if (parsed.length) {
        raw.push(...parsed);
        console.log(`[playlist] merged ${parsed.length} channels from ${src.name}`);
      }
    } catch (err) {
      console.warn(`[playlist] source ${src.name} failed: ${err.message}`);
    }
  }

  if (!raw.length) {
    if (cache.channels.length) {
      console.warn('[playlist] all sources failed; serving stale cache');
      return cache;
    }
    throw new Error('Unable to load any CIS TV playlist source');
  }

  const { byId, channels } = buildIndex(raw);
  cache = { at: now, channels, byId };
  return cache;
}

async function getChannelById(id) {
  const { byId } = await getChannels();
  return byId.get(id) || null;
}

async function getGenres() {
  const { channels } = await getChannels();
  const set = new Set(channels.map((c) => c.group).filter(Boolean));
  return Array.from(set).sort();
}

module.exports = {
  ID_PREFIX,
  getChannels,
  getChannelById,
  getGenres,
  parseM3U, // exported for testing
  slugify,
};
