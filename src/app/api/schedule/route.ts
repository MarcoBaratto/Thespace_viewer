import { NextResponse } from 'next/server';
import * as https from 'https';
import { createScheduleObservation, recordScheduleObservation, type ScheduleObservation, type RecordedScheduleObservation } from '../../../lib/scheduleHistory';

interface ScheduleSnapshot {
  data: unknown;
  observation: ScheduleObservation;
  recorded: RecordedScheduleObservation | null;
}

let cachedData: ScheduleSnapshot | null = null;
let cacheTimestamp = 0;
let inFlight: Promise<ScheduleSnapshot> | null = null;
const CACHE_DURATION = 60 * 60 * 1000;
const TOTAL_TIMEOUT = 55_000;
const apiUrl = 'https://www.thespacecinema.it/api/microservice/showings/cinemas/1016/films?minEmbargoLevel=3&includesSession=true&includeSessionAttributes=true';

function fetchHttps(url: string, timeout: number, deadline: AbortSignal, cookie?: string): Promise<{ status: number; data: string; cookies: string[]; lastModified?: string; date?: string; age?: string; requestId?: string }> {
  return new Promise((resolve, reject) => {
    // Both signals are wall-clock deadlines, including DNS, TLS and response streaming.
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(timeout)]);
    const req = https.get(url, { headers: cookie ? { Cookie: cookie } : undefined, signal }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({
        status: res.statusCode || 500, data, cookies: res.headers['set-cookie'] || [],
        lastModified: res.headers['last-modified'], date: res.headers.date, age: res.headers.age,
        requestId: typeof res.headers['x-request-id'] === 'string' ? res.headers['x-request-id'] : undefined,
      }));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

function isSchedule(data: unknown): boolean {
  return Array.isArray(data) || (typeof data === 'object' && data !== null && 'result' in data && Array.isArray(data.result));
}

function parseSchedule(text: string): unknown {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Schedule response was not valid JSON');
  }
  if (!isSchedule(data)) throw new Error('Schedule response did not contain a movie list');
  return data;
}

function reason(error: unknown): string {
  return error instanceof Error && error.name === 'AbortError' ? 'request timed out' : error instanceof Error ? error.message : 'unknown error';
}

function zenRowsDiagnostics(response: { status: number; data: string; requestId?: string }, apiKey: string) {
  let code: unknown = null;
  try {
    const body: unknown = JSON.parse(response.data);
    if (body && typeof body === 'object' && 'code' in body) code = body.code;
  } catch {
    // A non-JSON rejection still has a useful HTTP status and possibly a request ID.
  }
  // Only log identifiers, never free-form upstream text, URLs, or echoed credentials.
  const identifier = (value: unknown) => typeof value === 'string'
    && /^[A-Za-z0-9_-]{1,128}$/.test(value) && !value.includes(apiKey) ? value : null;
  return {
    upstreamStatus: response.status,
    zenRowsCode: identifier(code),
    zenRowsRequestId: identifier(response.requestId),
  };
}

async function observeSchedule(data: unknown, source: ScheduleObservation['source'], headers: { lastModified?: string; date?: string; age?: string }): Promise<ScheduleSnapshot> {
  const observation = createScheduleObservation(data, source, headers);
  let recorded: RecordedScheduleObservation | null = null;
  try {
    recorded = await recordScheduleObservation(observation);
  } catch {
    // History is best effort; a storage outage must not hide a successful schedule fetch.
    console.warn('Failed to persist schedule update observation');
  }
  console.log('Schedule update observation', recorded ?? observation);
  return { data, observation, recorded };
}

function scheduleResponse(snapshot: ScheduleSnapshot, cacheControl: string) {
  const { observation, recorded } = snapshot;
  const headers: Record<string, string> = {
    'Cache-Control': cacheControl,
    'X-Schedule-Fetched-At': observation.fetchedAt,
    'X-Schedule-Data-Hash': observation.dataHash,
    'X-Schedule-Programme-Hash': observation.programmeHash,
  };
  if (observation.upstreamLastModified) headers['X-Schedule-Upstream-Last-Modified'] = observation.upstreamLastModified;
  if (recorded?.lastDataChangeDetectedAt) headers['X-Schedule-Last-Change-Detected-At'] = recorded.lastDataChangeDetectedAt;
  if (recorded?.lastProgrammeChangeDetectedAt) headers['X-Schedule-Last-Programme-Change-Detected-At'] = recorded.lastProgrammeChangeDetectedAt;
  return NextResponse.json(snapshot.data, { headers });
}

async function fetchSchedule(): Promise<ScheduleSnapshot> {
  const started = Date.now();
  const deadline = AbortSignal.timeout(TOTAL_TIMEOUT);

  try {
    const homepage = await fetchHttps('https://www.thespacecinema.it/', 8000, deadline);
    if (homepage.status !== 200 || homepage.cookies.length === 0) throw new Error(`Homepage returned ${homepage.status} without a usable session`);
    const cookie = homepage.cookies.map(value => value.split(';')[0]).join('; ');
    const schedule = await fetchHttps(apiUrl, 8000, deadline, cookie);
    if (schedule.status !== 200) throw new Error(`Schedule returned ${schedule.status}`);
    const data = parseSchedule(schedule.data);
    console.log('Schedule fetched via direct session', { durationMs: Date.now() - started });
    return observeSchedule(data, 'direct', schedule);
  } catch (error) {
    console.warn('Direct schedule request failed; trying ZenRows', { reason: reason(error), durationMs: Date.now() - started });
  }

  if (deadline.aborted) throw new Error('Schedule request exceeded its deadline');
  const apiKey = process.env.ZENROWS_API_KEY;
  if (!apiKey) throw new Error('ZENROWS_API_KEY is not configured');

  const jsInstructions = [
    { wait: 3000 },
    { evaluate: `fetch('${apiUrl}').then(async r=>{ if (!r.ok) throw new Error('Schedule request failed'); const data=await r.json(); const headers={lastModified:r.headers.get('last-modified'),date:r.headers.get('date'),age:r.headers.get('age')}; const el=document.createElement('div'); el.id='api-data'; el.textContent=encodeURIComponent(JSON.stringify({data,headers})); document.body.replaceChildren(el); }).catch(()=>{ document.body.innerHTML = '<div id="api-data">error</div>'; })` },
    { wait_for: '#api-data' },
  ];
  const proxyUrl = `https://api.zenrows.com/v1/?apikey=${apiKey}&url=${encodeURIComponent('https://www.thespacecinema.it/')}&js_render=true&premium_proxy=true&antibot=true&js_instructions=${encodeURIComponent(JSON.stringify(jsInstructions))}`;
  const proxyStarted = Date.now();
  let diagnostics: ReturnType<typeof zenRowsDiagnostics> | undefined;
  try {
    const response = await fetchHttps(proxyUrl, 45000, deadline);
    if (response.status !== 200) {
      diagnostics = zenRowsDiagnostics(response, apiKey);
      throw new Error(`ZenRows returned ${response.status}`);
    }
    const match = response.data.match(/<div id="api-data">([\s\S]*?)<\/div>/);
    if (!match || match[1] === 'error') throw new Error('Failed to extract schedule from ZenRows');
    const extracted = JSON.parse(decodeURIComponent(match[1])) as { data: unknown; headers: { lastModified?: string; date?: string; age?: string } };
    const data = parseSchedule(JSON.stringify(extracted.data));
    console.log('Schedule fetched via ZenRows', { durationMs: Date.now() - proxyStarted, totalDurationMs: Date.now() - started });
    return observeSchedule(data, 'zenrows', extracted.headers);
  } catch (error) {
    console.error('ZenRows schedule request failed', { reason: reason(error), ...diagnostics, durationMs: Date.now() - proxyStarted, totalDurationMs: Date.now() - started });
    throw new Error('Schedule retrieval failed');
  }
}

export async function GET() {
  const isDev = process.env.NODE_ENV === 'development';
  const cacheControl = isDev ? 'no-store, max-age=0' : 'public, s-maxage=3600, stale-while-revalidate=7200';
  if (!isDev && cachedData && Date.now() - cacheTimestamp < CACHE_DURATION) {
    console.log('Serving schedule from instance cache');
    return scheduleResponse(cachedData, cacheControl);
  }

  try {
    // Share only concurrent work within this instance; clear failures so a later request can retry.
    if (!inFlight) {
      inFlight = fetchSchedule().then(data => {
        if (!isDev) {
          cachedData = data;
          cacheTimestamp = Date.now();
        }
        return data;
      }).finally(() => { inFlight = null; });
    } else {
      console.log('Joining in-flight schedule request');
    }
    const data = await inFlight;
    return scheduleResponse(data, cacheControl);
  } catch (error) {
    console.error('Schedule retrieval failed', { reason: reason(error) });
    return NextResponse.json({ error: 'Failed to fetch cinema schedule' }, { status: 502, headers: { 'Cache-Control': 'no-store' } });
  }
}
