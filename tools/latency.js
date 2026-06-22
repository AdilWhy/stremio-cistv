'use strict';

/**
 * Probe the latency of a CIS TV channel.
 *
 * Usage:
 *   node tools/latency.js <channel-id | stream-url>
 *   node tools/latency.js cistv_24kz
 *   node tools/latency.js https://.../playlist.m3u8
 *
 * Reports:
 *   - TTFB (network responsiveness) of the media playlist
 *   - Live delay behind real time, via EXT-X-PROGRAM-DATE-TIME when present,
 *     otherwise estimated from segment buffer × target duration.
 */

const playlist = require('../src/playlist');

const UA = 'Mozilla/5.0 (StremioCISTV-probe)';

async function timedFetch(url) {
  const start = Date.now();
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  const ttfb = Date.now() - start;
  const text = await res.text();
  return { res, text, ttfb, total: Date.now() - start };
}

function parsePlaylist(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  return {
    isMaster: lines.some((l) => l.startsWith('#EXT-X-STREAM-INF')),
    targetDuration: (() => {
      const l = lines.find((x) => x.startsWith('#EXT-X-TARGETDURATION'));
      return l ? parseFloat(l.split(':')[1]) : null;
    })(),
    segmentDurations: lines
      .filter((l) => l.startsWith('#EXTINF'))
      .map((l) => parseFloat(l.split(':')[1])),
    programDateTimes: lines
      .filter((l) => l.startsWith('#EXT-X-PROGRAM-DATE-TIME'))
      .map((l) => l.slice(l.indexOf(':') + 1)),
    // resolve first variant URL relative to the master, for master playlists
    firstVariant: (() => {
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
          for (let j = i + 1; j < lines.length; j++) {
            if (lines[j] && !lines[j].startsWith('#')) return lines[j];
          }
        }
      }
      return null;
    })(),
  };
}

async function resolveMediaPlaylist(url, depth = 0) {
  const probe = await timedFetch(url);
  const parsed = parsePlaylist(probe.text);
  if (parsed.isMaster && parsed.firstVariant && depth < 3) {
    const variantUrl = new URL(parsed.firstVariant, url).href;
    const inner = await resolveMediaPlaylist(variantUrl, depth + 1);
    return { ...inner, masterTtfb: probe.ttfb };
  }
  return { url, parsed, ttfb: probe.ttfb, total: probe.total };
}

async function main() {
  const arg = process.argv[2];
  if (!arg) {
    console.error('Usage: node tools/latency.js <channel-id | stream-url>');
    process.exit(1);
  }

  let url = arg;
  let name = arg;
  if (!/^https?:\/\//i.test(arg)) {
    const ch = await playlist.getChannelById(arg);
    if (!ch) {
      console.error(`Channel id "${arg}" not found. Run with a stream URL instead.`);
      process.exit(1);
    }
    url = ch.url;
    name = ch.name;
  }

  console.log(`Channel : ${name}`);
  console.log(`URL     : ${url}`);

  let media;
  try {
    media = await resolveMediaPlaylist(url);
  } catch (err) {
    console.error(`\n✗ Failed to fetch stream: ${err.message}`);
    process.exit(2);
  }

  const { parsed, ttfb } = media;
  console.log(`\nNetwork`);
  console.log(`  Media playlist TTFB : ${ttfb} ms${ttfb > 1000 ? '  (медленно)' : ''}`);
  if (media.masterTtfb != null) {
    console.log(`  Master playlist TTFB: ${media.masterTtfb} ms`);
  }

  if (!parsed.targetDuration && !parsed.segmentDurations.length) {
    console.log(`\n⚠ Это не HLS media-плейлист (или поток не отдал сегменты). Задержку оценить нельзя.`);
    return;
  }

  console.log(`\nHLS`);
  console.log(`  Target duration : ${parsed.targetDuration ?? 'n/a'} s`);
  console.log(`  Segments listed : ${parsed.segmentDurations.length}`);
  const avgSeg =
    parsed.segmentDurations.reduce((a, b) => a + b, 0) /
    (parsed.segmentDurations.length || 1);
  console.log(`  Avg segment     : ${avgSeg.toFixed(1)} s`);

  // Estimated player start delay: typically the player begins 3 segments from
  // the live edge (HLS spec recommendation).
  const seg = parsed.targetDuration || avgSeg;
  const estDelay = 3 * seg;
  console.log(`\nLive delay`);
  console.log(`  Оценка (3 × сегмент) : ~${estDelay.toFixed(0)} s от живого края`);

  // Most accurate: compare the last segment's wall-clock time to now.
  if (parsed.programDateTimes.length) {
    const last = parsed.programDateTimes[parsed.programDateTimes.length - 1];
    const segTime = Date.parse(last);
    if (!Number.isNaN(segTime)) {
      // last segment START + its duration ≈ live edge timestamp
      const liveEdge = segTime + avgSeg * 1000;
      const behind = (Date.now() - liveEdge) / 1000;
      console.log(`  По PROGRAM-DATE-TIME : ~${behind.toFixed(0)} s отставание края от текущего времени`);
      console.log(`  (плеер добавит ещё ~${estDelay.toFixed(0)} s буфера сверху)`);
    }
  } else {
    console.log(`  PROGRAM-DATE-TIME    : отсутствует (точное отставание не вычислить, только оценка)`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
