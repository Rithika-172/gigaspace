const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

// Configuration
const CONFIG = {
  API_BASE: 'https://space.gigaspace.org',
  SITE_BASE: 'https://gigalabs.in',
  BATCH_SIZE: 50, // Number of characters to process in each batch
  MAX_CONCURRENT: 4, // Maximum concurrent workers
  SECTIONS: ['discover', 'categories', 'featured', 'recent', 'trending', 'foryou'],
  CACHE_TTL: 1000 * 60 * 5, // 5 minutes cache TTL
};

// Promisified functions
const mkdir = promisify(fs.mkdir);
const writeFile = promisify(fs.writeFile);
const readFile = promisify(fs.readFile);
const stat = promisify(fs.stat);
const readdir = promisify(fs.readdir);
const unlink = promisify(fs.unlink);

// Cache for API responses
const cache = new Map();

async function fetchWithCache(url, options = {}) {
  const now = Date.now();
  const cacheKey = `${url}:${JSON.stringify(options)}`;
  
  // Check cache first
  if (cache.has(cacheKey)) {
    const { data, timestamp } = cache.get(cacheKey);
    if (now - timestamp < CONFIG.CACHE_TTL) {
      return JSON.parse(JSON.stringify(data)); // Return a deep copy
    }
  }
  
  // Fetch from API
  const fetch = (await import('node-fetch')).default;
  const response = await fetch(url, options);
  
  if (!response.ok) {
    throw new Error(`HTTP error! status: ${response.status}`);
  }
  
  const data = await response.json();
  
  // Update cache
  cache.set(cacheKey, {
    data,
    timestamp: now
  });
  
  return data;
}

async function processCharacterBatch(characters, baseHTML, start, end, section) {
  const results = [];
  
  for (let i = start; i < end && i < characters.length; i++) {
    const character = characters[i];
    const filePath = `./build/dashboard/${section}/chat/${character.id}/index.html`;
    
    try {
      // Create directory
      const dir = path.dirname(filePath);
      try {
        await mkdir(dir, { recursive: true });
      } catch (mkdirError) {
        throw new Error(`Failed to create directory ${dir}: ${mkdirError.message}`);
      }
      
      // Generate HTML content
      const title = `Chat with ${character.name}`;
      const description = character.bio || `Experience conversations with ${character.name}`;
      const image = character.image_url || `${CONFIG.SITE_BASE}/android-chrome-512x512.png`;
      
      let html = baseHTML;
      html = html.replace(/<title>[^<]*<\/title>/, `<title>${title} | GigaSpace</title>`);
      
      const metaTags = `
      <meta name="description" content="${description.substring(0, 160)}">
      <meta property="og:title" content="${title}">
      <meta property="og:description" content="${description.substring(0, 160)}">
      <meta property="og:image" content="${image}">
      <meta property="og:url" content="${CONFIG.SITE_BASE}/dashboard/${section}/chat/${character.id}">
      <meta name="twitter:card" content="summary_large_image">
      <meta name="twitter:title" content="${title}">
      <meta name="twitter:description" content="${description.substring(0, 160)}">
      <meta name="twitter:image" content="${image}">`;
      
      html = html.replace('</head>', `${metaTags}</head>`);
      
      // Write file
      try {
        await writeFile(filePath, html);
        results.push({ success: true, id: character.id, section, filePath });
      } catch (writeError) {
        throw new Error(`Failed to write file ${filePath}: ${writeError.message}`);
      }
      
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
    // First, ensure the build directory exists
    if (!fs.existsSync('./build')) {
      console.log('ℹ️ Build directory not found. Running build process...');
      const { execSync } = require('child_process');
      execSync('npm run build', { stdio: 'inherit' });
    }
    
    // Test write access with a unique filename
    const testFile = `./build/.test_${Date.now()}`;
    await writeFile(testFile, 'test');
    await unlink(testFile);
    
    return true;
  } catch (error) {
    console.error('❌ Cannot write to build directory:', error.message);
    console.error('Please ensure you have write permissions to the build directory.');
    return false;
  }
}

async function generateStaticFiles() {
  console.log('🚀 Starting optimized static file generation...');
  const startTime = Date.now();
  
  // Ensure build directory exists and is writable
  if (!(await ensureBuildDirectory())) {
    throw new Error('Cannot write to build directory. Please check permissions.');
  }
  
  try {
    // Load base HTML first
    let baseHTML;
    try {
      baseHTML = await readFile('./build/index.html', 'utf8');
    } catch (error) {
      throw new Error('Could not read build/index.html. Please run `npm run build` first.');
    }
    
    // Try to fetch characters from API with fallback to mock data
    let characters = [];
    try {
      console.log(`🌐 Fetching characters from: ${CONFIG.API_BASE}/characters`);
      const data = await fetchWithCache(`${CONFIG.API_BASE}/characters`);
      characters = Array.isArray(data) ? data : data.characters || [];
      console.log(`✅ Fetched ${characters.length} characters from API`);
    } catch (error) {
      console.warn('⚠️ Failed to fetch characters from API, using mock data. Error:', error.message);
      
      // Generate mock data
      console.log('🔄 Generating mock character data...');
      characters = Array.from({ length: 1200 }, (_, i) => ({
        id: i + 1,
        name: `Character ${i + 1}`,
        bio: `This is a mock character #${i + 1} for static site generation`,
        image_url: `${CONFIG.SITE_BASE}/android-chrome-512x512.png`
      }));      
      console.log(`✅ Generated ${characters.length} mock characters`);
    }
    
    if (characters.length === 0) {
      console.warn('⚠️ No characters found in the API response');
      return;
    }
    
    // Process in batches and sections
    let totalProcessed = 0;
    const totalToProcess = characters.length * CONFIG.SECTIONS.length;
    const startTime = Date.now();
    
    console.log(`🔄 Processing ${totalToProcess} pages in batches of ${CONFIG.BATCH_SIZE}...`);
    
    try {
      for (const section of CONFIG.SECTIONS) {
        const sectionStartTime = Date.now();
        console.log(`\n📂 Processing section: ${section}`);
        
        for (let i = 0; i < characters.length; i += CONFIG.BATCH_SIZE) {
          const batchStartTime = Date.now();
          const batchEnd = Math.min(i + CONFIG.BATCH_SIZE, characters.length);
          const batch = characters.slice(i, batchEnd);
          
          console.log(`  🔄 Processing batch ${Math.floor(i / CONFIG.BATCH_SIZE) + 1} (characters ${i + 1}-${batchEnd})`);
          
          try {
            const results = await processCharacterBatch(
              batch,
              baseHTML,
              0, // start index
              batch.length, // end index
              section
            );
            
            // Log batch results
            const successCount = results.filter(r => r.success).length;
            const errorCount = results.length - successCount;
            
            totalProcessed += successCount;
            const batchTime = ((Date.now() - batchStartTime) / 1000).toFixed(2);
            
            console.log(`  ✅ Batch complete: ${successCount} succeeded, ${errorCount} failed (${batchTime}s)`);
            
            if (errorCount > 0) {
              const errors = results.filter(r => !r.success);
              console.warn(`  ⚠️ Failed to process: ${errors.map(e => `#${e.id}`).join(', ')}`);
            }
            
            // Show progress
            const progress = Math.round((totalProcessed / totalToProcess) * 100);
            const elapsed = (Date.now() - startTime) / 1000;
            const estimatedTotal = (elapsed / (totalProcessed || 1)) * totalToProcess;
            const remaining = Math.max(0, estimatedTotal - elapsed);
            
            console.log(`  📊 Progress: ${progress}% (${totalProcessed}/${totalToProcess}) | ` +
                      `Elapsed: ${elapsed.toFixed(0)}s | ` +
                      `Remaining: ~${Math.ceil(remaining)}s`);
                      
          } catch (batchError) {
            console.error(`❌ Fatal error in batch processing:`, batchError);
            throw batchError;
          }
        }
        
        const sectionTime = ((Date.now() - sectionStartTime) / 60).toFixed(1);
        console.log(`\n✅ Completed section '${section}' in ${sectionTime} minutes`);
      }
    } catch (error) {
      console.error('\n❌ Fatal error during processing:', error);
      throw error;
    }
    
    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(`\n🎉 Successfully generated ${totalProcessed} static HTML files in ${duration}s`);
    
  } catch (error) {
    console.error('❌ Fatal error in generateStaticFiles:', error.message);
    throw error;
  }
}

// Run the generator
if (isMainThread) {
  generateStaticFiles()
    .then(() => process.exit(0))
    .catch(error => {
      console.error('❌ Error generating static files:', error.message);
      if (error.stack) {
        console.error('Stack:', error.stack);
      }
      process.exit(1);
    });
}
