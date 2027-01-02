import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { askClaude } from './books';
import type { PickOutcome } from './pick';

/**
 * Picks for the household's music app: albums to play next from its own Plex music library, albums to request, and the
 * songs for a playlist someone describes. The app sends the library and what this listener plays and likes, as Ithaca and Siren do; Athena reads no library itself.
 */

const Names = z.array(z.string().max(300)).max(60).optional();

const Album = z.object({
	id: z.string().min(1).max(64),
	title: z.string().min(1).max(300),
	artist: z.string().max(300).optional(),
	year: z.number().int().optional(),
	genres: z.array(z.string().max(60)).max(12).optional(),
	/** How many of its songs this listener has played. */
	plays: z.number().int().min(0).optional(),
	/** They liked songs on it. */
	liked: z.boolean().optional(),
});

/** What the app sends: maybe a request, the albums, and what this listener plays. */
export const MusicPickRequest = z
	.object({
		/** Empty for "what should I play next". */
		request: z.string().trim().max(500).default(''),
		count: z.number().int().min(0).max(12).default(8),
		albums: z.array(Album).max(5000),
		taste: z.object({ artists: Names, albums: Names, songs: Names, lately: Names }).optional(),
		/** Ids not to pick, such as albums played in the last days. */
		exclude: z.array(z.string().max(64)).max(5000).optional(),
		/** Albums not to suggest, as "title by artist": requested already, or turned down by the listener. */
		skip: z.array(z.string().max(600)).max(300).optional(),
		/** How many albums outside the library to suggest requesting. */
		suggest: z.number().int().min(0).max(12).default(0),
	})
	.refine((req) => (req.count > 0 && req.albums.length > 0) || req.suggest > 0, {
		message: 'Send albums to pick from, or ask for suggestions.',
		path: ['albums'],
	});
export type MusicPickRequest = z.infer<typeof MusicPickRequest>;

export const MusicPickResult = z.object({
	picks: z.array(z.object({ id: z.string(), reason: z.string() })),
	suggestions: z.array(
		z.object({
			title: z.string(),
			artist: z.string(),
			year: z.number().int().nullable(),
			reason: z.string(),
		}),
	),
});
type MusicPickResult = z.infer<typeof MusicPickResult>;
export type MusicPick = MusicPickResult['picks'][number];
export type MusicSuggestion = MusicPickResult['suggestions'][number];

export interface MusicPickOutcome {
	picks: MusicPick[];
	suggestions: MusicSuggestion[];
	usage: PickOutcome['usage'];
}

export const MUSIC_SYSTEM = `You help someone in a household choose what music to play next. You get the household's own albums as a list with ids, what this listener plays and likes, and sometimes a request in their own words.

Picks are albums from the library that this listener would enjoy now.
- Only use ids from the library list. Never pick anything that is not on it.
- When there is a request, what it asks for is a requirement: mood, genre, era, occasion, artist, what to avoid. The listener's taste only decides between albums that fit equally well. With no request, pick by their taste.
- Prefer albums they have played little or never over the ones they already play most.
- At most two albums by the same artist, unless the request is for that artist.
- The household shares one library, so it holds music that isn't this listener's. Judge only by what they play and like.
- Best fit first. Return fewer picks than asked when fewer fit, and none when nothing does.

Suggestions are albums the household does not have, for them to request. Give them only when asked for some.
- Real, released studio albums, each with its artist as music stores list it. No singles, compilations or live albums unless the request asks for them. Never one on the library list.
- They fit the request, or with no request the listener's taste, judged from what you know.
- Unless the request is for an artist: at most one album per artist, and at least half by artists the household doesn't have.
- Best fit first.

Each reason is one short sentence to the listener, as "you", of at most 10 words: what it sounds like or which artist you play it is close to. Never repeat the album's title or artist, and don't say how often something was played.`;

/** The answer's shape in words, for providers in JSON mode and local models. */
export const MUSIC_JSON_SHAPE = `Answer with only a JSON object in this shape, nothing before or after it:
{"picks": [{"id": "id from the library list", "reason": "..."}], "suggestions": [{"title": "...", "artist": "...", "year": number or null, "reason": "..."}]}`;

function albumLine(album: MusicPickRequest['albums'][number]): string {
	return [album.id, album.year ? `${album.title} (${album.year})` : album.title, album.artist ?? '', (album.genres ?? []).join(', ')].join(' | ');
}

/** The library: the cached part of the prompt, the same for everyone in the household whatever they played since. */
export function musicLibraryText(req: MusicPickRequest): string {
	if (!req.albums.length) return "The household's library has nothing to pick from.";
	return `The household's albums, one per line: id | title (year) | artist | genres\n\n${req.albums.map(albumLine).join('\n')}`;
}

export function musicRequestText(req: MusicPickRequest): string {
	const taste = req.taste;
	const known = [
		['Plays most', taste?.artists],
		['Favorite albums', taste?.albums],
		['Liked songs', taste?.songs],
		['Played lately', taste?.lately],
		[
			'Plays per album id',
			req.albums.filter((album) => album.plays || album.liked).map((album) => `${album.id} ${album.plays ?? 0}${album.liked ? ' liked' : ''}`),
		],
	]
		.filter((entry): entry is [string, string[]] => (entry[1]?.length ?? 0) > 0)
		.map(([label, names]) => `${label}: ${names.join('; ')}`);
	const parts = known.length ? [`What this listener plays:\n${known.join('\n')}\n`] : [];
	parts.push(req.request ? `Request: ${JSON.stringify(req.request)}` : 'No request: pick by their taste.');
	if (req.exclude?.length) parts.push(`Leave these ids out: ${req.exclude.join(', ')}`);
	if (req.skip?.length) parts.push(`Don't suggest: ${req.skip.join('; ')}`);
	parts.push(req.count && req.albums.length ? `Pick up to ${req.count}.` : 'Pick none.');
	parts.push(req.suggest ? `Suggest ${req.suggest} albums the household does not have, fewer only when fewer fit.` : 'Suggest none.');
	return parts.join('\n');
}

/** Picks from the list only, each once, never an excluded one. */
export function cleanMusicPicks(picks: MusicPick[], req: MusicPickRequest): MusicPick[] {
	if (req.count === 0) return [];
	const open = new Set(req.albums.map((album) => album.id));
	const used = new Set(req.exclude ?? []);
	const result: MusicPick[] = [];
	for (const pick of picks) {
		const id = pick.id.trim();
		if (!open.has(id) || used.has(id)) continue;
		used.add(id);
		result.push({ id, reason: pick.reason.trim() });
		if (result.length === req.count) break;
	}
	return result;
}

/** A name as two music stores would both write it: no accents, marks, "(Deluxe Edition)" or leading article. */
function plain(name: string): string {
	const text = name
		.normalize('NFKD')
		.replace(/\p{M}/gu, '')
		.toLowerCase()
		.replace(/\s*[([][^()[\]]*\b(deluxe|edition|remaster(ed)?|expanded|bonus|anniversary|explicit|reissue|mix|mono|stereo)\b[^()[\]]*[)\]]\s*$/u, '')
		.replace(/[^\p{L}\p{N}]+/gu, ' ')
		.trim();
	return text.replace(/^the (?=\S)/, '') || name.trim().toLowerCase();
}

const key = (title: string, artist: string) => `${plain(title)}|${plain(artist)}`;

/** Suggestions up to the number asked, each once, never an album that is in the library or to be skipped. */
export function cleanMusicSuggestions(suggestions: MusicSuggestion[], req: MusicPickRequest): MusicSuggestion[] {
	const used = new Set(req.albums.map((album) => key(album.title, album.artist ?? '')));
	for (const line of req.skip ?? []) {
		// Both names can hold " by " themselves.
		for (let at = line.indexOf(' by '); at > 0; at = line.indexOf(' by ', at + 1)) used.add(key(line.slice(0, at), line.slice(at + 4)));
	}
	const result: MusicSuggestion[] = [];
	for (const suggestion of suggestions) {
		if (result.length === req.suggest) break;
		const title = suggestion.title.trim();
		const artist = suggestion.artist.trim();
		const id = key(title, artist);
		// An album Plex has no artist for is known by its title alone.
		if (!title || !artist || used.has(id) || used.has(key(title, ''))) continue;
		used.add(id);
		result.push({ title, artist, year: suggestion.year, reason: suggestion.reason.trim() });
	}
	return result;
}

export async function pickMusic(client: Anthropic, model: string, req: MusicPickRequest): Promise<MusicPickOutcome> {
	const { result, usage } = await askClaude(client, model, MUSIC_SYSTEM, MusicPickResult, musicLibraryText(req), musicRequestText(req));
	return { picks: cleanMusicPicks(result.picks, req), suggestions: cleanMusicSuggestions(result.suggestions, req), usage };
}

// A playlist from a sentence.

const Song = z.object({
	id: z.string().trim().min(1).max(64),
	title: z.string().min(1).max(300),
	artist: z.string().max(300).optional(),
	album: z.string().max(300).optional(),
	year: z.number().int().optional(),
	genres: z.array(z.string().max(60)).max(12).optional(),
	seconds: z.number().min(0).optional(),
	/** How often this listener played it. */
	plays: z.number().int().min(0).optional(),
	liked: z.boolean().optional(),
});

/** What the app sends: the listener's words, and the songs to choose from. */
export const MusicPlaylistRequest = z.object({
	request: z.string().trim().min(1).max(500),
	/** The most songs to choose. */
	count: z.number().int().min(1).max(100).default(60),
	songs: z.array(Song).min(1).max(3000),
});
export type MusicPlaylistRequest = z.infer<typeof MusicPlaylistRequest>;

export const MusicPlaylistResult = z.object({ title: z.string(), songs: z.array(z.string()) });
type MusicPlaylistResult = z.infer<typeof MusicPlaylistResult>;

export interface MusicPlaylistOutcome extends MusicPlaylistResult {
	usage: PickOutcome['usage'];
}

export const PLAYLIST_SYSTEM = `You make a playlist for someone in a household out of songs the household owns. You get the songs as a list with ids, and what they asked for in their own words.

- Only use ids from the list, each once.
- What they ask for is a requirement: mood, tempo, genre, era, occasion, theme, artist, what to avoid, how long. Judge each song by what you know of it, not only by its genre or album: an upbeat album has slow songs too. Leave out a song you can't place.
- What they played or liked only decides between songs that fit equally well.
- Choose about 25 songs unless they ask for a number, or for a length of time: then add up the songs' lengths to come close to it. Fewer when fewer fit, and none when nothing does.
- At most four songs by one artist, unless they ask for that artist or for few artists.
- Put them in the order they should play: open with a song that says what the playlist is, let each song lead to the next, and keep songs by one artist apart.

The title is a name for the playlist in two to four plain words, in the language of the request. No quotes, emoji or the word "playlist".`;

export const PLAYLIST_JSON_SHAPE = `Answer with only a JSON object in this shape, nothing before or after it:
{"title": "...", "songs": ["id from the list", "..."]}`;

/** The songs: the cached part of the prompt, the same until the library changes. */
export function playlistSongsText(req: MusicPlaylistRequest): string {
	const lines = req.songs.map((song) => {
		const seconds = Math.round(song.seconds ?? 0);
		return [
			song.id,
			song.title,
			song.artist ?? '',
			song.year ? `${song.album ?? ''} (${song.year})` : (song.album ?? ''),
			(song.genres ?? []).join(', '),
			seconds ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : '',
		]
			.map((part) => part.replace(/[\s|]+/g, ' '))
			.join(' | ');
	});
	return `The household's songs, one per line: id | title | artist | album (year) | genres | length\n\n${lines.join('\n')}`;
}

export function playlistRequestText(req: MusicPlaylistRequest): string {
	const known = req.songs.filter((song) => song.plays || song.liked).map((song) => `${song.id} ${song.plays ?? 0}${song.liked ? ' liked' : ''}`);
	const parts = known.length ? [`Plays per song id: ${known.join('; ')}\n`] : [];
	parts.push(`Request: ${JSON.stringify(req.request)}`, `Choose at most ${req.count}.`);
	return parts.join('\n');
}

/** Songs from the list only, each once, and a title even when the model gave none. */
export function cleanPlaylist(result: MusicPlaylistResult, req: MusicPlaylistRequest): MusicPlaylistResult {
	const open = new Set(req.songs.map((song) => song.id));
	const songs: string[] = [];
	for (const one of result.songs) {
		const id = one.trim();
		if (open.delete(id)) songs.push(id);
		if (songs.length === req.count) break;
	}
	return { title: result.title.trim().slice(0, 100) || req.request.slice(0, 60), songs };
}

export async function makePlaylist(client: Anthropic, model: string, req: MusicPlaylistRequest): Promise<MusicPlaylistOutcome> {
	const { result, usage } = await askClaude(client, model, PLAYLIST_SYSTEM, MusicPlaylistResult, playlistSongsText(req), playlistRequestText(req));
	return { ...cleanPlaylist(result, req), usage };
}
