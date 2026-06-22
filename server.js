'use strict';

const { serveHTTP } = require('stremio-addon-sdk');
const { createAddon } = require('./src/addon');

const PORT = parseInt(process.env.PORT, 10) || 7000;

(async () => {
  try {
    const addonInterface = await createAddon();
    await serveHTTP(addonInterface, { port: PORT });
    console.log(`\nCIS TV addon running.`);
    console.log(`Install in Stremio with this manifest URL:`);
    console.log(`  http://127.0.0.1:${PORT}/manifest.json\n`);
  } catch (err) {
    console.error('Failed to start addon:', err);
    process.exit(1);
  }
})();
