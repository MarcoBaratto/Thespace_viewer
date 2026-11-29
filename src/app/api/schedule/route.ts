import { NextResponse } from 'next/server';
import * as https from 'https';

let cachedData: unknown = null;
let cacheTimestamp: number = 0;
const CACHE_DURATION = 60 * 60 * 1000; // 1 hour
const apiUrl = 'https://www.thespacecinema.it/api/microservice/showings/cinemas/1016/films?minEmbargoLevel=3&includesSession=true&includeSessionAttributes=true';

function fetchHttps(url: string, timeout: number, cookie?: string): Promise<{ status: number; data: string; cookies: string[] }> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: cookie ? { Cookie: cookie } : undefined, timeout }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode || 500, data, cookies: res.headers['set-cookie'] || [] }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Upstream request timed out')));
    req.on('error', reject);
  });
}

function isSchedule(data: unknown): boolean {
  return Array.isArray(data) || (typeof data === 'object' && data !== null && 'result' in data && Array.isArray(data.result));
}

export async function GET() {
  const now = Date.now();
  const isDev = process.env.NODE_ENV === 'development';

  // Check in-memory cache if not in development
  if (!isDev && cachedData && (now - cacheTimestamp < CACHE_DURATION)) {
    console.log('Serving schedule from cache');
    return NextResponse.json(cachedData, {
      headers: {
        'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=7200',
      }
    });
  }

  try {
    console.log('Fetching fresh schedule from API...');

    try {
      const homepage = await fetchHttps('https://www.thespacecinema.it/', 8000);
      if (homepage.status !== 200 || homepage.cookies.length === 0) throw new Error(`Homepage returned ${homepage.status} without a usable session`);
      const cookie = homepage.cookies.map(value => value.split(';')[0]).join('; ');
      const schedule = await fetchHttps(apiUrl, 8000, cookie);
      if (schedule.status !== 200) throw new Error(`Schedule returned ${schedule.status}`);
      const data: unknown = JSON.parse(schedule.data);
      if (!isSchedule(data)) throw new Error('Schedule response did not contain a movie list');
      if (!isDev) {
        cachedData = data;
        cacheTimestamp = Date.now();
      }
      return NextResponse.json(data, { headers: { 'Cache-Control': isDev ? 'no-store, max-age=0' : 'public, s-maxage=3600, stale-while-revalidate=7200' } });
    } catch (error) {
      console.warn('Direct schedule request failed; trying ZenRows:', error instanceof Error ? error.message : 'unknown error');
    }
    
    const apiKey = process.env.ZENROWS_API_KEY;
    if (!apiKey) {
      throw new Error('ZENROWS_API_KEY is not configured');
    }

    // We instruct ZenRows to bypass Cloudflare on the homepage, and then run this Javascript 
    // INSIDE the authenticated browser context to fetch the API and inject it into the DOM.
    const jsInstructions = [
      { wait: 3000 },
      { evaluate: `fetch('${apiUrl}').then(r=>r.text()).then(t=>{ document.body.innerHTML = '<div id="api-data">' + t + '</div>'; }).catch(e=>{ document.body.innerHTML = '<div id="api-data">error</div>'; })` },
      { wait_for: "#api-data" }
    ];

    const proxyUrl = `https://api.zenrows.com/v1/?apikey=${apiKey}&url=${encodeURIComponent('https://www.thespacecinema.it/')}&js_render=true&premium_proxy=true&antibot=true&js_instructions=${encodeURIComponent(JSON.stringify(jsInstructions))}`;

    const response = await fetchHttps(proxyUrl, 45000);

    if (response.status !== 200) {
      return NextResponse.json(
        { error: `ZenRows responded with status ${response.status}`, raw: response.data.substring(0, 500) },
        { status: response.status === 422 ? 502 : response.status }
      );
    }

    const match = response.data.match(/<div id="api-data">([\s\S]*?)<\/div>/);
    if (!match || match[1] === 'error') {
      return NextResponse.json(
        { error: 'Failed to extract JSON from ZenRows browser context', raw: response.data.substring(0, 500) },
        { status: 502 }
      );
    }

    let data;
    try {
      data = JSON.parse(match[1]);
    } catch {
      return NextResponse.json(
        { error: 'API did not return valid JSON', raw_text: match[1].substring(0, 500) },
        { status: 502 }
      );
    }
    if (!isSchedule(data)) {
      return NextResponse.json({ error: 'Schedule response did not contain a movie list' }, { status: 502 });
    }

    // Update cache if not in development
    if (!isDev) {
      cachedData = data;
      cacheTimestamp = Date.now();
    }

    return NextResponse.json(data, {
      headers: {
        'Cache-Control': isDev 
          ? 'no-store, max-age=0' 
          : 'public, s-maxage=3600, stale-while-revalidate=7200',
      }
    });
  } catch (error: unknown) {
    console.error('Error fetching cinema schedule:', error);
    return NextResponse.json(
      { error: 'Failed to fetch cinema schedule', details: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    );
  }
}
