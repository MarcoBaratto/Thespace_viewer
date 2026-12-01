'use client';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import useSWR from 'swr';
import { format } from 'date-fns';
import { Movie } from '../types';

import DashboardHeader from './DashboardHeader';
import MovieGrid from './MovieGrid';
import MovieTimeline from './MovieTimeline';
import MovieCatalog from './MovieCatalog';
import MovieDetail from './MovieDetail';
import SeatMapModal from './SeatMapModal';

const fetcher = async (url: string) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Schedule request failed (${response.status})`);
  return response.json();
};
const movieHistoryFetcher = async (url: string) => {
  const response = await fetch(url);
  if (!response.ok) return { dates: {} as Record<string, string> };
  return response.json() as Promise<{ dates: Record<string, string> }>;
};

export default function CinemaDashboard() {
  const [date, setDate] = useState<Date>(new Date());
  const [viewMode, setViewMode] = useState<'movie' | 'time' | 'catalog'>('movie');
  const [catalogQuery, setCatalogQuery] = useState('');
  const [selectedMovieId, setSelectedMovieId] = useState<string | null>(null);
  const [selectedSala, setSelectedSala] = useState<string | null>(null);
  const [favorites, setFavorites] = useState<string[]>([]);
  const initialDateResolved = useRef(false);

  // Load favorites from local storage on mount
  useEffect(() => {
    const saved = localStorage.getItem('cinema_favorites');
    if (saved) {
      try {
        setFavorites(JSON.parse(saved));
      } catch (e) {
        console.error('Failed to parse favorites');
      }
    }
  }, []);

  const toggleFavorite = (id: string, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setFavorites(prev => {
      const newFavs = prev.includes(id) ? prev.filter(f => f !== id) : [...prev, id];
      localStorage.setItem('cinema_favorites', JSON.stringify(newFavs));
      return newFavs;
    });
  };

  const handleSelectMovie = (id: string | null) => {
    if (id) {
      window.history.pushState(null, '', `#${id}`);
      setSelectedMovieId(id);
    } else {
      window.history.pushState(null, '', window.location.pathname);
      setSelectedMovieId(null);
    }
  };

  useEffect(() => {
    const handlePopState = () => {
      const hash = window.location.hash.replace('#', '');
      setSelectedMovieId(hash || null);
    };
    handlePopState();
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // Use SWR for data fetching
  const { data: apiData, error, isLoading, isValidating, mutate } = useSWR('/api/schedule', fetcher, {
    revalidateOnFocus: false, // Prevents unnecessary refetches on tab focus given it's proxied
    dedupingInterval: 60000,
  });
  const { data: movieHistory } = useSWR('/api/movie-start-dates', movieHistoryFetcher, {
    revalidateOnFocus: false,
    dedupingInterval: 60000,
  });

  const allMovies: Movie[] = useMemo(() => {
    if (apiData && Array.isArray(apiData.result)) return apiData.result;
    if (Array.isArray(apiData)) return apiData;
    return [];
  }, [apiData]);

  // Extract all unique dates
  const dates = useMemo(() => {
    const dateSet = new Set<string>();
    allMovies.forEach(m => {
      m.showingGroups?.forEach(g => {
        if (g.sessions && g.sessions.length > 0) {
          dateSet.add(g.date);
        }
      });
    });
    
    let parsedDates = Array.from(dateSet).sort().map(dStr => new Date(`${dStr.slice(0, 10)}T00:00:00`));
    if (parsedDates.length === 0) {
      parsedDates = [new Date()];
    }
    return parsedDates;
  }, [allMovies]);

  // On first load, skip dates that have no remaining showtimes (for example, late at night).
  useEffect(() => {
    if (apiData === undefined || initialDateResolved.current) return;
    initialDateResolved.current = true;

    const now = Date.now();
    const today = format(new Date(), 'yyyy-MM-dd');
    const datesWithUpcomingShowings = new Set<string>();

    allMovies.forEach(movie => {
      movie.showingGroups?.forEach(group => {
        if (group.sessions?.some(session => new Date(session.startTime).getTime() > now)) {
          datesWithUpcomingShowings.add(group.date.slice(0, 10));
        }
      });
    });

    if (datesWithUpcomingShowings.has(today)) return;

    const firstUpcomingDate = Array.from(datesWithUpcomingShowings).sort()[0];
    if (firstUpcomingDate) {
      setDate(new Date(`${firstUpcomingDate}T00:00:00`));
    }
  }, [apiData, allMovies]);

  // Filter movies for the currently selected date
  const dateStr = format(date, 'yyyy-MM-dd');
  
  const moviesForSelectedDate = useMemo(() => {
    const filtered = allMovies.map(movie => {
      const groupForDate = movie.showingGroups?.find(g => g.date.startsWith(dateStr));
      if (groupForDate && groupForDate.sessions.length > 0) {
        return {
          ...movie,
          showingGroups: [groupForDate] 
        };
      }
      return null;
    }).filter(Boolean) as Movie[];
    
    // Sort so favorites are first
    return filtered.sort((a, b) => {
      const aFav = favorites.includes(a.filmId);
      const bFav = favorites.includes(b.filmId);
      if (aFav && !bFav) return -1;
      if (!aFav && bFav) return 1;
      return 0;
    });
  }, [allMovies, dateStr, favorites]);

  // Extract all sessions for timeline view
  const allSessions = useMemo(() => {
    return moviesForSelectedDate.flatMap(movie => 
      movie.showingGroups.flatMap(group => 
        group.sessions.map(session => ({
          ...session,
          movieId: movie.filmId,
          movieTitle: movie.filmTitle,
          poster: movie.posterImageSrc,
          duration: movie.runningTime,
        }))
      )
    ).sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime());
  }, [moviesForSelectedDate]);

  const selectedMovie = selectedMovieId ? allMovies.find(m => m.filmId === selectedMovieId) : null;
  const refreshWarning = error && apiData ? (
    <div role="alert" className="mx-auto mt-4 flex max-w-6xl flex-wrap items-center justify-center gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
      <span>Impossibile aggiornare gli orari. I dati mostrati potrebbero non essere aggiornati.</span>
      <button type="button" onClick={() => void mutate()} disabled={isValidating} className="font-semibold underline underline-offset-4 disabled:opacity-50">
        {isValidating ? 'Aggiornamento...' : 'Riprova'}
      </button>
    </div>
  ) : null;

  if (selectedMovie) {
    return (
      <div className="min-h-screen bg-[#0a0a0a] text-gray-200 pb-12 font-sans selection:bg-amber-500/30">
        <SeatMapModal selectedSala={selectedSala} onClose={() => setSelectedSala(null)} />
        {refreshWarning}
        <MovieDetail 
          movie={selectedMovie} 
          onBack={() => handleSelectMovie(null)} 
          onSelectSala={setSelectedSala}
          isFavorite={favorites.includes(selectedMovie.filmId)}
          onToggleFavorite={toggleFavorite}
        />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#0a0a0a] text-gray-200 pb-12 font-sans selection:bg-amber-500/30">
      <SeatMapModal selectedSala={selectedSala} onClose={() => setSelectedSala(null)} />
      
      <DashboardHeader 
        dates={dates}
        selectedDate={date}
        onSelectDate={setDate}
        viewMode={viewMode}
        onChangeViewMode={setViewMode}
      />

      <main className="max-w-6xl mx-auto px-4 mt-8">
        {refreshWarning}
        {isLoading ? (
          <div className="flex flex-col items-center justify-center py-32 space-y-4">
            <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-r-2 border-amber-500"></div>
            <p className="text-amber-500/80 font-medium tracking-widest uppercase text-sm animate-pulse">Caricamento...</p>
          </div>
        ) : error && !apiData ? (
           <div className="flex flex-col items-center justify-center py-32 space-y-4 text-red-500">
             <p className="text-lg font-medium">Errore nel caricamento dei dati.</p>
             <button type="button" onClick={() => void mutate()} disabled={isValidating} className="font-semibold underline underline-offset-4 disabled:opacity-50">
               {isValidating ? 'Caricamento...' : 'Riprova'}
             </button>
           </div>
        ) : viewMode === 'catalog' ? (
          <MovieCatalog 
            movies={allMovies} 
            searchQuery={catalogQuery}
            onSearchQueryChange={setCatalogQuery}
            firstShowingDates={movieHistory?.dates ?? {}}
            onSelectMovie={handleSelectMovie} 
            favorites={favorites}
            onToggleFavorite={toggleFavorite}
          />
        ) : viewMode === 'movie' ? (
          <MovieGrid movies={moviesForSelectedDate} onSelectMovie={handleSelectMovie} onSelectSala={setSelectedSala} />
        ) : (
          <MovieTimeline sessions={allSessions} onSelectMovie={handleSelectMovie} onSelectSala={setSelectedSala} />
        )}
      </main>
    </div>
  );
}
