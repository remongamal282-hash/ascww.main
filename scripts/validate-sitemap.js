import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectDirectory = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const sitemapPath = path.join(projectDirectory, 'public', 'sitemap.xml');
const maxUrls = 50_000;
const maxBytes = 50 * 1024 * 1024;
const xml = fs.readFileSync(sitemapPath, 'utf8');
const rootMatch = xml.match(
  /^<\?xml version="1\.0" encoding="UTF-8"\?>\s*<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">([\s\S]*)<\/urlset>\s*$/,
);

if (!rootMatch) {
  throw new Error('Sitemap is not a well-formed XML urlset.');
}

if (/<(?:changefreq|priority)\b/i.test(xml)) {
  throw new Error('Sitemap must not contain changefreq or priority.');
}

const body = rootMatch[1];
const urlBlocks = [...body.matchAll(/<url>([\s\S]*?)<\/url>/g)];
const remainingBody = body.replace(/<url>[\s\S]*?<\/url>/g, '').trim();
if (remainingBody) {
  throw new Error('Sitemap contains content outside URL entries.');
}

if (urlBlocks.length === 0 || urlBlocks.length > maxUrls) {
  throw new Error(`Sitemap URL count is outside the allowed range: ${urlBlocks.length}.`);
}

const urls = urlBlocks.map(([, block]) => {
  const entryMatch = block.match(/^<loc>([\s\S]*?)<\/loc>(?:<lastmod>([\s\S]*?)<\/lastmod>)?$/);
  if (!entryMatch) {
    throw new Error(`Invalid sitemap URL entry: ${block}`);
  }

  const encodedLocation = entryMatch[1];
  if (/&(?!amp;|lt;|gt;|quot;|apos;)/.test(encodedLocation)) {
    throw new Error(`Invalid XML entity in sitemap URL: ${encodedLocation}`);
  }

  const location = encodedLocation
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
  const url = new URL(location);

  if (url.protocol !== 'https:' || url.host !== 'ascww.org') {
    throw new Error(`Non-canonical sitemap URL: ${location}`);
  }
  if (url.search || url.hash) {
    throw new Error(`Sitemap URL must not include a query or fragment: ${location}`);
  }
  if (url.pathname === '/services/search' || url.pathname === '/school-registration') {
    throw new Error(`Non-indexable route found in sitemap: ${location}`);
  }

  const lastmod = entryMatch[2];
  if (lastmod && !/^\d{4}-\d{2}-\d{2}$/.test(lastmod)) {
    throw new Error(`Invalid lastmod date: ${lastmod}`);
  }

  return location;
});

if (new Set(urls).size !== urls.length) {
  throw new Error('Sitemap contains duplicate URLs.');
}

if (Buffer.byteLength(xml, 'utf8') > maxBytes) {
  throw new Error('Sitemap exceeds the 50 MB uncompressed limit.');
}

if (process.argv.includes('--check-urls')) {
  for (const location of urls) {
    const response = await fetch(location, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    await response.body?.cancel();
    if (response.status !== 200) {
      throw new Error(`Expected HTTP 200 for ${location}; received ${response.status}.`);
    }
  }
  console.log(`HTTP check passed for all ${urls.length} sitemap URLs.`);
}

console.log(`Sitemap valid: ${urls.length} unique canonical URLs, ${Buffer.byteLength(xml, 'utf8')} bytes.`);
