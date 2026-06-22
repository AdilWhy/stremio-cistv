'use strict';

const { addonBuilder } = require('stremio-addon-sdk');
const playlist = require('./playlist');

const CATALOG_ID = 'cistv';

/**
 * Build a Stremio meta preview object from a channel.
 */
function toMetaPreview(ch) {
  return {
    id: ch.id,
    type: 'tv',
    name: ch.name,
    poster: ch.logo || undefined,
    posterShape: 'square',
    logo: ch.logo || undefined,
    genres: ch.group ? [ch.group] : undefined,
  };
}

/**
 * Build a stream object. Some Kazakh CDNs require specific request headers
 * (User-Agent / Referer); when present we proxy them through Stremio.
 */
function toStream(ch) {
  const hasHeaders = ch.headers && Object.keys(ch.headers).length > 0;
  const stream = {
    url: ch.url,
    name: 'CIS TV',
    title: ch.name,
  };
  if (hasHeaders) {
    stream.behaviorHints = {
      notWebReady: true,
      proxyHeaders: { request: ch.headers },
    };
  }
  return stream;
}

/**
 * Creates the addon interface. Async because the genre list in the manifest is
 * populated from the live playlist so Stremio shows working category filters.
 */
async function createAddon() {
  let genres = [];
  try {
    genres = await playlist.getGenres();
  } catch (err) {
    console.warn(`[addon] could not preload genres: ${err.message}`);
  }

  const manifest = {
    id: 'community.cis.tv',
    version: '1.1.0',
    name: 'CIS TV',
    description:
      'Тікелей эфир / прямой эфир. Live CIS TV channels — Kazakh (Qazaqstan) and popular Russian-language channels: national, sport, regional and entertainment broadcasters.',
    logo: 'https://dummyimage.com/512x512/0b3d91/ffffff.png&text=CIS+TV',
    background: 'https://dummyimage.com/1280x720/0b3d91/ffffff.png&text=CIS+TV',
    resources: ['catalog', 'meta', 'stream'],
    types: ['tv'],
    idPrefixes: [playlist.ID_PREFIX],
    catalogs: [
      {
        type: 'tv',
        id: CATALOG_ID,
        name: 'CIS TV',
        extra: [
          {
            name: 'genre',
            options: genres,
            isRequired: false,
          },
          { name: 'search', isRequired: false },
          { name: 'skip', isRequired: false },
        ],
      },
    ],
  };

  const builder = new addonBuilder(manifest);

  builder.defineCatalogHandler(async ({ type, id, extra }) => {
    if (type !== 'tv' || id !== CATALOG_ID) return { metas: [] };
    const { channels } = await playlist.getChannels();

    let list = channels;
    if (extra && extra.genre) {
      list = list.filter((c) => c.group === extra.genre);
    }
    if (extra && extra.search) {
      const q = extra.search.toLowerCase();
      list = list.filter((c) => c.name.toLowerCase().includes(q));
    }

    const skip = extra && extra.skip ? parseInt(extra.skip, 10) || 0 : 0;
    const page = list.slice(skip, skip + 100);

    return { metas: page.map(toMetaPreview) };
  });

  builder.defineMetaHandler(async ({ type, id }) => {
    if (type !== 'tv') return { meta: null };
    const ch = await playlist.getChannelById(id);
    if (!ch) return { meta: null };

    return {
      meta: {
        ...toMetaPreview(ch),
        background: ch.logo || undefined,
        description: `${ch.name} — тікелей эфир (${ch.group}).`,
        // Embedding the stream in the meta lets Stremio play directly.
        streams: [toStream(ch)],
      },
    };
  });

  builder.defineStreamHandler(async ({ type, id }) => {
    if (type !== 'tv') return { streams: [] };
    const ch = await playlist.getChannelById(id);
    if (!ch) return { streams: [] };
    return { streams: [toStream(ch)] };
  });

  return builder.getInterface();
}

module.exports = { createAddon };
