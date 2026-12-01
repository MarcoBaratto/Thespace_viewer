import { NextResponse } from 'next/server';
import { getScheduleHistory } from '../../../lib/scheduleHistory';

export async function GET() {
  try {
    return NextResponse.json(await getScheduleHistory(), { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    console.error('Failed to read schedule update history');
    return NextResponse.json({ error: 'Failed to read schedule update history' }, {
      status: 503,
      headers: { 'Cache-Control': 'no-store' },
    });
  }
}
