import { NextResponse } from 'next/server';
import { getMovieFirstShowingDates } from '../../../lib/movieHistory';

export async function GET() {
  try {
    const history = await getMovieFirstShowingDates();
    return NextResponse.json(history, {
      headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' },
    });
  } catch (error) {
    console.error('Failed to read movie start dates:', error);
    return NextResponse.json({ dates: {}, lastRun: null }, { status: 503 });
  }
}
