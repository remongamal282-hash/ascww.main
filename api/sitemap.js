import sitemapPaths from '../src/constants/sitemap-routes.json' with { type: 'json' };

const SITE_URL = 'https://ascww.org';
const SITEMAP_NAMESPACE = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const MAX_URLS = 50_000;
const MAX_BYTES = 50 * 1024 * 1024;
const URLSET_HEADER = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="${SITEMAP_NAMESPACE}">\n`;
const URLSET_FOOTER = '</urlset>\n';

const xmlEscape = (value) => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;');

const toStringValue = (value) => {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  return '';
};

const extractItems = (payload) => {
  const candidates = [
    payload,
    payload?.data,
    payload?.data?.data,
    payload?.value,
    payload?.items,
  ];
  const items = candidates.find(Array.isArray);
  if (!items) {
    throw new Error('Sitemap content API returned an unsupported response shape.');
  }
  return items;
};

const getRouteId = (item, type) => {
  const directId = item.id ?? item.slug;
  if (directId !== undefined && directId !== null && toStringValue(directId)) {
    return toStringValue(directId);
  }

  if (type === 'news') return '';

  const title = toStringValue(item.title);
  const createdAt = toStringValue(item.created_at);
  const secondaryDate = type === 'project'
    ? toStringValue(item.updated_at)
    : toStringValue(item.expiration_date);
  return [title, createdAt, secondaryDate].filter(Boolean).join('|');
};

const toLastModified = (value) => {
  const raw = toStringValue(value);
  if (!raw) return '';
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
};

const normalizeApiBase = () => {
  const configuredBase = process.env.SITEMAP_API_BASE_URL || process.env.BACKEND_BASE_URL || 'https://backend.ascww.org';
  const base = configuredBase.replace(/\/+$/, '');
  return base.toLowerCase().endsWith('/api') ? base : `${base}/api`;
};

const fetchItems = async (endpoint, fetchImpl) => {
  const response = await fetchImpl(endpoint, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`Sitemap content API returned HTTP ${response.status}: ${endpoint}`);
  }
  return extractItems(await response.json());
};

const buildDynamicEntries = async (apiBase, fetchImpl) => {
  const groups = [
    { type: 'news', endpoint: `${apiBase}/news`, route: '/news' },
    { type: 'project', endpoint: `${apiBase}/projects/home`, route: '/projects' },
    { type: 'tender', endpoint: `${apiBase}/tenders`, route: '/tenders' },
  ];
  const results = await Promise.all(groups.map(async (group) => ({
    ...group,
    items: await fetchItems(group.endpoint, fetchImpl),
  })));

  return results.flatMap(({ type, route, items }) => items
    .filter((item) => item && typeof item === 'object' && Number(item.active ?? 1) !== 0)
    .flatMap((item) => {
      const id = getRouteId(item, type);
      if (!id) return [];
      const location = `${SITE_URL}${route}/${encodeURIComponent(id)}`;
      const lastmod = toLastModified(item.updated_at);
      return [{ location, lastmod }];
    }));
};

const buildUrlSet = (entries) => {
  const content = entries.map(({ location, lastmod }) => {
    const lastmodTag = lastmod ? `<lastmod>${lastmod}</lastmod>` : '';
    return `  <url><loc>${xmlEscape(location)}</loc>${lastmodTag}</url>\n`;
  }).join('');
  return `${URLSET_HEADER}${content}${URLSET_FOOTER}`;
};

const splitIntoSitemaps = (entries) => {
  const chunks = [];
  let chunk = [];
  let byteLength = Buffer.byteLength(URLSET_HEADER + URLSET_FOOTER, 'utf8');

  for (const entry of entries) {
    const lastmodTag = entry.lastmod ? `<lastmod>${entry.lastmod}</lastmod>` : '';
    const line = `  <url><loc>${xmlEscape(entry.location)}</loc>${lastmodTag}</url>\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (chunk.length && (chunk.length === MAX_URLS || byteLength + lineBytes > MAX_BYTES)) {
      chunks.push(chunk);
      chunk = [];
      byteLength = Buffer.byteLength(URLSET_HEADER + URLSET_FOOTER, 'utf8');
    }
    if (byteLength + lineBytes > MAX_BYTES) {
      throw new Error('A single URL exceeds the 50 MB sitemap size limit.');
    }
    chunk.push(entry);
    byteLength += lineBytes;
  }

  if (chunk.length || chunks.length === 0) chunks.push(chunk);
  return chunks;
};

const buildSitemapIndex = (count) => {
  const entries = Array.from({ length: count }, (_, index) => (
    `  <sitemap><loc>${SITE_URL}/sitemap-${index + 1}.xml</loc></sitemap>\n`
  )).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="${SITEMAP_NAMESPACE}">\n${entries}</sitemapindex>\n`;
};

export async function buildSitemapResponse({ part = '', fetchImpl = fetch, apiBase = normalizeApiBase() } = {}) {
  const staticEntries = sitemapPaths.map((route) => ({ location: `${SITE_URL}${route}`, lastmod: '' }));
  const dynamicEntries = await buildDynamicEntries(apiBase, fetchImpl);
  const entriesByLocation = new Map(
    [...staticEntries, ...dynamicEntries].map((entry) => [entry.location, entry]),
  );
  const entries = [...entriesByLocation.values()];
  const chunks = splitIntoSitemaps(entries);

  if (part) {
    const partNumber = Number(part);
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > chunks.length || chunks.length === 1) {
      return { status: 404, body: 'Sitemap not found.' };
    }
    return { status: 200, body: buildUrlSet(chunks[partNumber - 1]) };
  }

  return {
    status: 200,
    body: chunks.length === 1 ? buildUrlSet(chunks[0]) : buildSitemapIndex(chunks.length),
  };
}

export default async function handler(request, response) {
  const method = String(request?.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    response.setHeader('Allow', 'GET, HEAD');
    response.status(405).send('Method not allowed.');
    return;
  }

  const part = request?.query?.part ?? '';
  try {
    const result = await buildSitemapResponse({ part });
    response.setHeader('Content-Type', 'application/xml; charset=utf-8');
    response.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=3600');
    response.status(result.status).send(method === 'HEAD' ? '' : result.body);
  } catch (error) {
    console.error('Unable to build sitemap:', error);
    response.setHeader('Content-Type', 'text/plain; charset=utf-8');
    response.status(502).send(method === 'HEAD' ? '' : 'Unable to load public content for the sitemap.');
  }
}
