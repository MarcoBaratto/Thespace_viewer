const REDIS_KEY = 'cinema:1016:movie-first-showing-dates';
const LAST_RUN_KEY = 'cinema:1016:movie-history:last-run';

interface RedisResult<T> {
  result?: T;
  error?: string;
}

function getRedisConfig() {
  // Vercel's Upstash integration uses KV_REST_API_*; standalone Upstash uses UPSTASH_REDIS_REST_*.
  const url = (process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL)?.replace(/\/$/, '');
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;

  if (!url || !token) {
    throw new Error('Upstash is not configured. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN, or KV_REST_API_URL and KV_REST_API_TOKEN.');
  }

  return { url, token };
}

async function redisCommand<T>(command: unknown[]): Promise<T> {
  const { url, token } = getRedisConfig();
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(command),
    cache: 'no-store',
  });

  const payload = await response.json() as RedisResult<T>;
  if (!response.ok || payload.error) {
    throw new Error(payload.error || `Upstash request failed (${response.status})`);
  }

  return payload.result as T;
}

async function redisPipeline<T>(commands: unknown[][]): Promise<Array<RedisResult<T>>> {
  const { url, token } = getRedisConfig();
  const response = await fetch(`${url}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(commands),
    cache: 'no-store',
  });

  const payload = await response.json() as Array<RedisResult<T>>;
  if (!response.ok || !Array.isArray(payload)) {
    throw new Error(`Upstash pipeline request failed (${response.status})`);
  }

  return payload;
}

export interface MovieFirstShowingRun {
  success: true;
  ranAt: string;
  moviesSeen: number;
  datesRecorded: number;
}

export async function recordFirstShowingDates(movies: unknown[]) {
  const candidates = movies.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const movie = item as { filmId?: unknown; showingGroups?: unknown };
    if (typeof movie.filmId !== 'string' || !Array.isArray(movie.showingGroups)) return [];

    const dates = movie.showingGroups.flatMap((group) => {
      if (!group || typeof group !== 'object') return [];
      const showingGroup = group as { date?: unknown; sessions?: unknown };
      if (typeof showingGroup.date !== 'string' || !Array.isArray(showingGroup.sessions) || showingGroup.sessions.length === 0) return [];
      const date = showingGroup.date.slice(0, 10);
      return /^\d{4}-\d{2}-\d{2}$/.test(date) ? [date] : [];
    }).sort();

    return dates[0] ? [{ filmId: movie.filmId, date: dates[0] }] : [];
  });

  let datesRecorded = 0;
  if (candidates.length > 0) {
    const commands = candidates.map(({ filmId, date }) => ['HSETNX', REDIS_KEY, filmId, date]);
    const results = await redisPipeline<number>(commands);
    if (!Array.isArray(results) || results.length !== candidates.length) {
      throw new Error('Upstash returned an unexpected response while recording movie dates.');
    }
    for (const result of results) {
      if (result.error) throw new Error(result.error);
      if (result.result === 1) datesRecorded += 1;
    }
  }

  const run: MovieFirstShowingRun = {
    success: true,
    ranAt: new Date().toISOString(),
    moviesSeen: candidates.length,
    datesRecorded,
  };
  await redisCommand(['SET', LAST_RUN_KEY, JSON.stringify(run)]);
  return run;
}

function normalizeHash(value: unknown): Record<string, string> {
  if (Array.isArray(value)) {
    const dates: Record<string, string> = {};
    for (let index = 0; index + 1 < value.length; index += 2) {
      if (typeof value[index] === 'string' && typeof value[index + 1] === 'string') {
        dates[value[index] as string] = value[index + 1] as string;
      }
    }
    return dates;
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  }
  return {};
}

export async function getMovieFirstShowingDates() {
  const rawDates = await redisCommand<unknown>(['HGETALL', REDIS_KEY]);
  const rawLastRun = await redisCommand<string | null>(['GET', LAST_RUN_KEY]);
  let lastRun: MovieFirstShowingRun | null = null;

  if (rawLastRun) {
    try {
      const parsed = JSON.parse(rawLastRun) as MovieFirstShowingRun;
      if (parsed.success && typeof parsed.ranAt === 'string') lastRun = parsed;
    } catch {
      // Ignore malformed status data; the dates remain usable.
    }
  }

  return { dates: normalizeHash(rawDates), lastRun };
}
