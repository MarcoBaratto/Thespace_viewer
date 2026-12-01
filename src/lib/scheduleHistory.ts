import { createHash } from 'node:crypto';

const STATE_KEY = '{cinema:1016:schedule-history}:latest';
const HISTORY_KEY = '{cinema:1016:schedule-history}:observations';
const HISTORY_LIMIT = 2000;

export interface ScheduleObservation {
  fetchedAt: string;
  source: 'direct' | 'zenrows';
  upstreamLastModified: string | null;
  upstreamDate: string | null;
  upstreamAgeSeconds: number | null;
  dataHash: string;
  programmeHash: string;
  movieCount: number;
  sessionCount: number;
  latestShowingDate: string | null;
}

export interface RecordedScheduleObservation extends ScheduleObservation {
  firstObservedAt: string;
  previousFetchedAt: string | null;
  dataChanged: boolean | null;
  programmeChanged: boolean | null;
  lastDataChangeDetectedAt: string | null;
  lastProgrammeChangeDetectedAt: string | null;
}

// Movie/session ordering and JSON property ordering do not indicate publication changes.
function canonicalize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalize).sort().join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalize((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function hash(value: unknown): string {
  return createHash('sha256').update(canonicalize(value)).digest('hex');
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function httpDate(value?: string): string | null {
  const date = value ? Date.parse(value) : NaN;
  return Number.isFinite(date) ? new Date(date).toISOString() : null;
}

export function createScheduleObservation(
  data: unknown,
  source: ScheduleObservation['source'],
  headers: { lastModified?: string; date?: string; age?: string },
  fetchedAt = new Date().toISOString(),
): ScheduleObservation {
  const movies = Array.isArray(data) ? data : object(data).result;
  if (!Array.isArray(movies)) throw new Error('Schedule response did not contain a movie list');
  // Ignore ticket availability and booking URLs when looking for programme changes.
  // Expired sessions disappearing still count as changes; this is not proof of an editorial update.
  const programme = movies.map(item => {
    const movie = object(item);
    return {
      filmId: movie.filmId,
      showingGroups: Array.isArray(movie.showingGroups) ? movie.showingGroups.map(item => {
        const group = object(item);
        return {
          date: group.date,
          sessions: Array.isArray(group.sessions) ? group.sessions.map(item => {
            const session = object(item);
            return {
              sessionId: session.sessionId,
              startTime: session.startTime,
              endTime: session.endTime,
              screenName: session.screenName,
              attributes: session.attributes,
            };
          }) : [],
        };
      }) : [],
    };
  });
  const age = headers.age && /^\d+$/.test(headers.age) ? Number(headers.age) : NaN;
  const groups = programme.flatMap(movie => movie.showingGroups);
  const showingDates = groups.flatMap(group => typeof group.date === 'string' && group.sessions.length > 0 ? [group.date.slice(0, 10)] : []).sort();
  return {
    fetchedAt,
    source,
    upstreamLastModified: httpDate(headers.lastModified),
    upstreamDate: httpDate(headers.date),
    upstreamAgeSeconds: Number.isSafeInteger(age) ? age : null,
    dataHash: hash(movies),
    programmeHash: hash(programme),
    movieCount: movies.length,
    sessionCount: groups.reduce((count, group) => count + group.sessions.length, 0),
    latestShowingDate: showingDates.at(-1) ?? null,
  };
}

function redisConfig() {
  const url = (process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL)?.replace(/\/$/, '');
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
  return url && token ? { url, token } : null;
}

async function redisCommand<T>(command: unknown[]): Promise<T | null> {
  const config = redisConfig();
  if (!config) return null;
  const response = await fetch(config.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
    cache: 'no-store',
    signal: AbortSignal.timeout(2500),
  });
  const payload = await response.json() as { result?: T; error?: string };
  if (!response.ok || payload.error || payload.result === undefined) {
    throw new Error('Schedule history storage request failed');
  }
  return payload.result;
}

// Compare and append atomically across server instances. A late older request must not
// move the baseline backwards or create a false change on the following request.
export const RECORD_OBSERVATION_SCRIPT = `
local observation = cjson.decode(ARGV[1])
local rawPrevious = redis.call('GET', KEYS[1])
observation.firstObservedAt = observation.fetchedAt
observation.previousFetchedAt = cjson.null
observation.dataChanged = cjson.null
observation.programmeChanged = cjson.null
observation.lastDataChangeDetectedAt = cjson.null
observation.lastProgrammeChangeDetectedAt = cjson.null
if rawPrevious then
  local previous = cjson.decode(rawPrevious)
  if observation.fetchedAt <= previous.fetchedAt then return rawPrevious end
  observation.firstObservedAt = previous.firstObservedAt
  observation.previousFetchedAt = previous.fetchedAt
  observation.dataChanged = observation.dataHash ~= previous.dataHash
  observation.programmeChanged = observation.programmeHash ~= previous.programmeHash
  observation.lastDataChangeDetectedAt = previous.lastDataChangeDetectedAt
  observation.lastProgrammeChangeDetectedAt = previous.lastProgrammeChangeDetectedAt
  if observation.dataChanged then observation.lastDataChangeDetectedAt = observation.fetchedAt end
  if observation.programmeChanged then observation.lastProgrammeChangeDetectedAt = observation.fetchedAt end
end
local encoded = cjson.encode(observation)
redis.call('SET', KEYS[1], encoded)
redis.call('LPUSH', KEYS[2], encoded)
redis.call('LTRIM', KEYS[2], 0, tonumber(ARGV[2]) - 1)
return encoded
`;

function normalizeRecordedObservation(value: RecordedScheduleObservation): RecordedScheduleObservation {
  // Upstash's Lua JSON implementation omits null properties. Restore the public
  // schema explicitly, while preserving false change flags and an Age of zero.
  return {
    ...value,
    upstreamLastModified: value.upstreamLastModified ?? null,
    upstreamDate: value.upstreamDate ?? null,
    upstreamAgeSeconds: value.upstreamAgeSeconds ?? null,
    latestShowingDate: value.latestShowingDate ?? null,
    previousFetchedAt: value.previousFetchedAt ?? null,
    dataChanged: value.dataChanged ?? null,
    programmeChanged: value.programmeChanged ?? null,
    lastDataChangeDetectedAt: value.lastDataChangeDetectedAt ?? null,
    lastProgrammeChangeDetectedAt: value.lastProgrammeChangeDetectedAt ?? null,
  };
}

export async function recordScheduleObservation(observation: ScheduleObservation): Promise<RecordedScheduleObservation | null> {
  const result = await redisCommand<string>(['EVAL', RECORD_OBSERVATION_SCRIPT, 2, STATE_KEY, HISTORY_KEY, JSON.stringify(observation), HISTORY_LIMIT]);
  if (!result) return null;
  const recorded = normalizeRecordedObservation(JSON.parse(result) as RecordedScheduleObservation);
  // Do not attach newer history to an older response in a concurrent fetch.
  return recorded.fetchedAt === observation.fetchedAt && recorded.dataHash === observation.dataHash ? recorded : null;
}

export async function getScheduleHistory() {
  const result = await redisCommand<string[]>(['LRANGE', HISTORY_KEY, 0, HISTORY_LIMIT - 1]);
  return {
    configured: result !== null,
    observations: (result ?? []).map(item => normalizeRecordedObservation(JSON.parse(item) as RecordedScheduleObservation)),
  };
}
