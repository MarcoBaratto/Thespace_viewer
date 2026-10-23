import { NextResponse } from 'next/server';
import { recordFirstShowingDates } from '../../../../lib/movieHistory';

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: 'CRON_SECRET is not configured' }, { status: 500 });
  }
  if (request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const scheduleUrl = new URL('/api/schedule', request.url);
    const scheduleResponse = await fetch(scheduleUrl, { cache: 'no-store' });
    if (!scheduleResponse.ok) {
      return NextResponse.json({ error: `Schedule request failed (${scheduleResponse.status})` }, { status: 502 });
    }

    const scheduleData: unknown = await scheduleResponse.json();
    const movies = Array.isArray(scheduleData)
      ? scheduleData
      : scheduleData && typeof scheduleData === 'object' && 'result' in scheduleData && Array.isArray(scheduleData.result)
        ? scheduleData.result
        : null;

    if (!movies) {
      return NextResponse.json({ error: 'Schedule response did not contain a movie list' }, { status: 502 });
    }

    const result = await recordFirstShowingDates(movies);
    console.log('Recorded movie first-showing history:', result);
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('Failed to record movie first-showing history:', error);
    return NextResponse.json({ error: 'Failed to record movie history' }, { status: 500 });
  }
}
