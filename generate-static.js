const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const { isMainThread } = require('worker_threads');

// Configuration
const CONFIG = {
  API_BASE: 'https://space.gigaspace.org',
  SITE_BASE: 'https://gigalabs.in',
  BATCH_SIZE: 50,
  MAX_CONCURRENT: 4,
  SECTIONS: ['discover', 'categories', 'featured', 'recent', 'trending', 'foryou'],
  CACHE_TTL: 1000 * 60 * 5, // 5 minutes
  MAX_CHARACTERS: 1335
};

// Promisified functions
const mkdir = promisify(fs.mkdir);
const writeFile = promisify(fs.writeFile);
const readFile = promisify(fs.readFile);
const unlink = promisify(fs.unlink);

// Cache for API responses
const cache = new Map();

async function fetchWithCache(url, options = {}) {
  const now = Date.now();
  const cacheKey = `${url}:${JSON.stringify(options)}`;

  if (cache.has(cacheKey)) {
    const { data, timestamp } = cache.get(cacheKey);
    if (now - timestamp < CONFIG.CACHE_TTL) {
      return JSON.parse(JSON.stringify(data));
    }
  }

  const fetch = (await import('node-fetch')).default;
  const response = await fetch(url, options);

  if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);

  const data = await response.json();
  cache.set(cacheKey, { data, timestamp: now });

  return data;
}

async function processCharacterBatch(characters, baseHTML, start, end, section) {
  const results = [];

  for (let i = start; i < end && i < characters.length; i++) {
    const character = characters[i];

    // Handle invalid IDs (greater than MAX_CHARACTERS)
    let isNotFound = false;
    if (character.id > CONFIG.MAX_CHARACTERS || !character.name) {
      isNotFound = true;
    }

    const charId = isNotFound ? "not-found" : character.id;
    const filePath = `./build/dashboard/${section}/chat/${charId}/index.html`;

    try {
      // Create directory
      const dir = path.dirname(filePath);
      await mkdir(dir, { recursive: true });

      // Generate content
      const title = isNotFound ? "Character not found" : `Chat with ${character.name}`;
      const description = isNotFound
        ? "Details not found"
        : character.bio || `Experience conversations with ${character.name}`;
      const image = isNotFound
        ? `${CONFIG.SITE_BASE}/android-chrome-512x512.png`
        : character.image_url || `${CONFIG.SITE_BASE}/images/characters/${character.id}.png`;

      // Build standalone OG page with redirect
      const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>${title} | GigaSpace</title>
  <meta name="description" content="${description.substring(0, 160)}">
  <meta property="og:title" content="${title}">
  <meta property="og:description" content="${description.substring(0, 160)}">
  <meta property="og:image" content="${image}">
  <meta property="og:url" content="${CONFIG.SITE_BASE}/dashboard/${section}/chat/${charId}">
  <meta property="og:type" content="website">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${title}">
  <meta name="twitter:description" content="${description.substring(0, 160)}">
  <meta name="twitter:image" content="${image}">
</head>
<body>
  <h2>${title}</h2>
  <p>Redirecting to the app...</p>
  <script>
    window.location.href = "${CONFIG.SITE_BASE}/dashboard/${section}/chat/${charId}";
  </script>
</body>
</html>`;

      // Write file
      await writeFile(filePath, html);
      results.push({ success: true, id: charId, section, filePath });

    } catch (error) {
      console.error(`❌ Error processing character ${character.id} for section ${section}:`, error.message);
      results.push({
        success: false,
        id: character.id,
        section,
        error: error.message,
        filePath
      });
    }
  }

  return results;
}

async function ensureBuildDirectory() {
  try {
    if (!fs.existsSync('./build')) {
      console.log('ℹ️ Build directory not found. Creating...');
      await mkdir('./build', { recursive: true });

      // Create a basic index.html if missing
      const indexFile = './build/index.html';
      if (!fs.existsSync(indexFile)) {
        const baseHTML = `
        <!DOCTYPE html>
        <html>
        <head>
          <title>GigaSpace</title>
        </head>
        <body>
          <h1>Welcome to GigaSpace</h1>
        </body>
        </html>`;
        await writeFile(indexFile, baseHTML);
      }
    }

    const testFile = `./build/.test_${Date.now()}`;
    await writeFile(testFile, 'test');
    await unlink(testFile);

    return true;
  } catch (error) {
    console.error('❌ Cannot write to build directory:', error.message);
    return false;
  }
}

async function generateStaticFiles() {
  console.log('🚀 Starting optimized static file generation...');
  const startTime = Date.now();

  if (!(await ensureBuildDirectory())) {
    throw new Error('Cannot write to build directory.');
  }

  try {
    let baseHTML;
    try {
      baseHTML = await readFile('./build/index.html', 'utf8');
    } catch {
      throw new Error('Could not read build/index.html');
    }

    let characters = [];
    try {
      console.log(`🌐 Fetching characters from: ${CONFIG.API_BASE}/characters`);
      const data = await fetchWithCache(`${CONFIG.API_BASE}/characters`);
      characters = Array.isArray(data) ? data : data.characters || [];
      console.log(`✅ Fetched ${characters.length} characters from API`);
    } catch (error) {
      console.warn('⚠️ API fetch failed, using mock data:', error.message);

      characters = Array.from({ length: CONFIG.MAX_CHARACTERS }, (_, i) => ({
        id: i + 1,
        name: `Character ${i + 1}`,
        bio: `This is a mock character #${i + 1}`,
        image_url: `${CONFIG.SITE_BASE}/images/characters/${i + 1}.png`
      }));
      console.log(`✅ Generated ${characters.length} mock characters`);
    }

    if (characters.length === 0) {
      console.warn('⚠️ No characters available');
      return;
    }

    // Add a fallback "not found" entry
    characters.push({
      id: CONFIG.MAX_CHARACTERS + 1,
      name: null,
      bio: null,
      image_url: null
    });

    let totalProcessed = 0;
    const totalToProcess = characters.length * CONFIG.SECTIONS.length;

    console.log(`🔄 Processing ${totalToProcess} pages...`);

    for (const section of CONFIG.SECTIONS) {
      console.log(`\n📂 Section: ${section}`);
      for (let i = 0; i < characters.length; i += CONFIG.BATCH_SIZE) {
        const batch = characters.slice(i, i + CONFIG.BATCH_SIZE);

        const results = await processCharacterBatch(
          batch, baseHTML, 0, batch.length, section
        );

        const successCount = results.filter(r => r.success).length;
        totalProcessed += successCount;

        console.log(`  ✅ Batch done: ${successCount} pages created`);
      }
    }

    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(`\n🎉 Generated ${totalProcessed} pages in ${duration}s`);

  } catch (error) {
    console.error('❌ Fatal error:', error.message);
    throw error;
  }
}

if (isMainThread) {
  generateStaticFiles()
    .then(() => process.exit(0))
    .catch(err => {
      console.error(err);
      process.exit(1);
    });
}
