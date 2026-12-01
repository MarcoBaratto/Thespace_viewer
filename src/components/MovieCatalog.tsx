'use client';

import React, { useRef } from 'react';
import { format } from 'date-fns';
import { it } from 'date-fns/locale';
import { Globe, ChevronRight, Search, Star, X } from 'lucide-react';
import Image from 'next/image';
import { Movie } from '../types';
import { isSessionOriginalLanguage } from '../utils/helpers';

interface MovieCatalogProps {
  movies: Movie[];
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  firstShowingDates: Record<string, string>;
  onSelectMovie: (id: string) => void;
  favorites: string[];
  onToggleFavorite: (id: string, e: React.MouseEvent) => void;
}

const getFirstShowingDate = (movie: Movie) => movie.showingGroups
  ?.filter(group => group.sessions?.length > 0)
  .map(group => group.date)
  .sort()[0] ?? null;

const normalizeSearch = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('it').trim();

export default function MovieCatalog({ movies, searchQuery, onSearchQueryChange, firstShowingDates, onSelectMovie, favorites, onToggleFavorite }: MovieCatalogProps) {
  const searchInputRef = useRef<HTMLInputElement>(null);
  const normalizedQuery = normalizeSearch(searchQuery);
  const getCatalogDate = (movie: Movie) => firstShowingDates[movie.filmId] ?? getFirstShowingDate(movie);

  // Keep favorites first, then order by the saved first scheduled showing date.
  const sortedMovies = movies.filter(movie => normalizeSearch(movie.filmTitle).includes(normalizedQuery)).sort((a, b) => {
    const aFav = favorites.includes(a.filmId);
    const bFav = favorites.includes(b.filmId);
    if (aFav && !bFav) return -1;
    if (!aFav && bFav) return 1;

    const aDate = getCatalogDate(a);
    const bDate = getCatalogDate(b);
    if (aDate && bDate && aDate !== bDate) return aDate.localeCompare(bDate);
    if (aDate && !bDate) return -1;
    if (!aDate && bDate) return 1;
    return a.filmTitle.localeCompare(b.filmTitle, 'it');
  });

  return (
    <div className="space-y-6">
      <div role="search" aria-label="Ricerca nel catalogo" className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="w-full sm:max-w-md">
          <label htmlFor="catalog-search" className="mb-2 block text-sm font-medium text-gray-200">Cerca nel catalogo</label>
          <div className="relative">
            <Search size={20} aria-hidden="true" className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              ref={searchInputRef}
              id="catalog-search"
              type="search"
              value={searchQuery}
              onChange={event => onSearchQueryChange(event.target.value)}
              placeholder="Cerca un film..."
              autoComplete="off"
              aria-controls="catalog-results"
              className="w-full appearance-none rounded-xl border border-white/15 bg-[#18181b] py-3 pl-11 pr-12 text-base text-white caret-amber-400 placeholder:text-gray-400 focus-visible:border-amber-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/40 [&::-webkit-search-cancel-button]:appearance-none"
            />
            {searchQuery && (
              <button
                type="button"
                aria-label="Cancella ricerca"
                onClick={() => {
                  onSearchQueryChange('');
                  searchInputRef.current?.focus();
                }}
                className="absolute right-1 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-lg text-gray-400 transition-colors hover:bg-white/5 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
              >
                <X size={18} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
        <p role="status" aria-atomic="true" className="text-sm text-gray-400 sm:pb-3">
          {normalizedQuery ? `${sortedMovies.length} di ${movies.length} film` : `${movies.length} film`}
        </p>
      </div>
      <div id="catalog-results">
        {sortedMovies.length === 0 ? (
          <div className="py-16 text-center">
            <p className="text-lg font-medium text-white">{normalizedQuery ? 'Nessun film trovato' : 'Nessun film in catalogo'}</p>
            {normalizedQuery && <p className="mt-2 text-sm text-gray-400">Prova con un altro titolo o cancella la ricerca.</p>}
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-5">
            {sortedMovies.map((movie, index) => {
              const firstDate = getCatalogDate(movie);
              const firstDateStr = firstDate ? format(new Date(firstDate), 'd MMM', { locale: it }) : null;
              const isFav = favorites.includes(movie.filmId);

              return (
                <button
                  key={movie.filmId}
                  onClick={() => onSelectMovie(movie.filmId)}
                  className="bg-[#141414] rounded-2xl shadow-lg border border-white/5 overflow-hidden flex flex-col text-left hover:border-amber-500/50 hover:shadow-amber-500/10 transition-all duration-500 group flex-1 h-full hover:-translate-y-1 relative"
                >
                  <div
                    className="absolute top-2 right-2 z-30 p-2 bg-black/40 backdrop-blur-sm rounded-full hover:bg-black/60 transition-colors"
                    onClick={(e) => onToggleFavorite(movie.filmId, e)}
                  >
                    <Star size={16} className={isFav ? "text-amber-500 fill-amber-500" : "text-white/70"} />
                  </div>

                  <div className="w-full aspect-[2/3] relative bg-black shrink-0 overflow-hidden">
                    <div className="absolute inset-0 bg-black/20 group-hover:bg-transparent transition-colors z-10 duration-500"></div>
                    <Image
                      src={movie.posterImageSrc}
                      alt={movie.filmTitle}
                      fill
                      priority={index < 8}
                      sizes="(max-width: 640px) 50vw, (max-width: 768px) 33vw, 20vw"
                      className="object-cover group-hover:scale-110 transition-transform duration-700 ease-out"
                    />
                  </div>
                  <div className="p-4 flex flex-col flex-1 relative z-20 bg-[#141414]">
                    <h3 className="font-bold text-sm text-white leading-snug line-clamp-2 group-hover:text-amber-400 transition-colors pr-6">{movie.filmTitle}</h3>
                    <div className="flex flex-col gap-1 mt-2">
                      {firstDateStr && (
                        <div className="text-[10px] text-gray-500 font-bold uppercase tracking-wider">
                          Dal {firstDateStr}
                        </div>
                      )}
                      {movie.showingGroups?.some(g => g.sessions.some(s => isSessionOriginalLanguage(s.attributes))) && (
                        <div className="inline-flex items-center gap-1 text-emerald-500 text-[10px] font-bold uppercase tracking-wider">
                          <Globe size={10} /> V.O. Disponibile
                        </div>
                      )}
                    </div>
                    <div className="mt-auto pt-3 flex items-center text-xs text-amber-500 font-bold uppercase tracking-widest opacity-0 group-hover:opacity-100 transition-opacity duration-300 transform translate-y-2 group-hover:translate-y-0">
                      Vedi <ChevronRight size={14} className="ml-1" />
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
