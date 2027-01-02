import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import { PickError, type PickOutcome } from './pick';

/**
 * Picks for Siren: the listener's next audiobooks from their own Audiobookshelf library, and books to request. Siren
 * sends the library and the listener's history with each request, as Ithaca does; Athena reads no library itself.
 */

const Names = z.array(z.string().max(300)).max(60).optional();

const Book = z.object({
	id: z.string().min(1).max(64),
	title: z.string().min(1).max(300),
	author: z.string().max(300).optional(),
	narrator: z.string().max(300).optional(),
	/** "Name #2" or just the name. */
	series: z.string().max(300).optional(),
	genres: z.array(z.string().max(60)).max(12).optional(),
	hours: z.number().positive().max(500).optional(),
	year: z.number().int().optional(),
	/** Audible's average, out of 5. */
	rating: z.number().min(0).max(5).optional(),
	status: z.enum(['finished', 'listening', 'unstarted']).optional(),
	liked: z.boolean().optional(),
});

/** What Siren sends: maybe a request, the library, and what this listener thinks of what they've heard. */
export const BookPickRequest = z
	.object({
		/** Empty for "what should I listen to next". */
		request: z.string().trim().max(500).default(''),
		count: z.number().int().min(0).max(12).default(9),
		books: z.array(Book).max(5000),
		taste: z.object({ liked: Names, finished: Names, listening: Names }).optional(),
		/** Ids already on screen: never picked again. */
		exclude: z.array(z.string().max(64)).max(5000).optional(),
		/** How many books outside the library to suggest requesting. */
		suggest: z.number().int().min(0).max(12).default(0),
	})
	.refine((req) => (req.count > 0 && req.books.length > 0) || req.suggest > 0, {
		message: 'Send books to pick from, or ask for suggestions.',
		path: ['books'],
	});
export type BookPickRequest = z.infer<typeof BookPickRequest>;

export const BookPickResult = z.object({
	picks: z.array(z.object({ id: z.string(), reason: z.string() })),
	suggestions: z.array(
		z.object({
			title: z.string(),
			author: z.string(),
			year: z.number().int().nullable(),
			reason: z.string(),
		}),
	),
});
type BookPickResult = z.infer<typeof BookPickResult>;
export type BookPick = BookPickResult['picks'][number];
export type BookSuggestion = BookPickResult['suggestions'][number];

export interface BookPickOutcome {
	picks: BookPick[];
	suggestions: BookSuggestion[];
	usage: PickOutcome['usage'];
}

export const BOOKS_SYSTEM = `You help a household choose their next audiobook. You get their own audiobook library as a list with ids, what this listener liked, finished or is listening to, and sometimes a request in their own words.

Picks are books from the library that this listener would enjoy next.
- Only use ids from the library list. Never pick anything that is not on it.
- Never pick a book this listener finished or is listening to.
- When there is a request, what it asks for is a requirement: mood, genre, length, narrator, series, what to avoid. The listener's taste only decides between books that fit equally well. With no request, pick by their taste.
- Lengths are in hours.
- In a series, pick the earliest book they haven't finished, never a later one.
- Unless the request is narrow, make the picks different from each other.
- Best fit first. Return fewer picks than asked when fewer fit, and none when nothing does.

Suggestions are audiobooks the household does not have, for them to request. Give them only when asked for some.
- Real, released audiobooks, each with its author. Never one on the library list.
- They fit the request, or with no request the listener's taste, judged from what you know.
- In a series, suggest the earliest book the library doesn't have.
- Best fit first. Unless the request is narrow, make them different from each other.

Each reason is one sentence of at most 15 words on why the book fits this listener. Be specific, give no spoilers and do not repeat the title.`;

/** The answer's shape in words, for providers in JSON mode and local models. */
export const BOOKS_JSON_SHAPE = `Answer with only a JSON object in this shape, nothing before or after it:
{"picks": [{"id": "id from the library list", "reason": "..."}], "suggestions": [{"title": "...", "author": "...", "year": number or null, "reason": "..."}]}`;

function bookLine(book: BookPickRequest['books'][number]): string {
	const history = [book.status === 'unstarted' ? '' : (book.status ?? ''), book.liked ? 'liked' : ''].filter(Boolean).join(', ');
	return [
		book.id,
		book.year ? `${book.title} (${book.year})` : book.title,
		book.author ?? '',
		book.narrator ? `read by ${book.narrator}` : '',
		book.series ?? '',
		(book.genres ?? []).join(', '),
		book.hours ? `${Math.round(book.hours * 10) / 10} h` : '',
		book.rating !== undefined ? `Audible ${book.rating}` : '',
		history,
	].join(' | ');
}

/** The library and the listener's taste: the cached part of the prompt. */
export function booksLibraryText(req: BookPickRequest): string {
	const parts = req.books.length
		? [
				"The household's audiobooks, one per line: id | title (year) | author | narrator | series | genres | length | rating | this listener's history",
				req.books.map(bookLine).join('\n'),
			]
		: ["The household's library has nothing to pick from."];
	const taste = req.taste;
	const lines = [
		['Liked', taste?.liked],
		['Finished lately', taste?.finished],
		['Listening to', taste?.listening],
	]
		.filter((entry): entry is [string, string[]] => (entry[1]?.length ?? 0) > 0)
		.map(([label, names]) => `${label}: ${names.join('; ')}`);
	if (lines.length) parts.push(`What this listener has heard:\n${lines.join('\n')}`);
	return parts.join('\n\n');
}

export function booksRequestText(req: BookPickRequest): string {
	const parts = [req.request ? `Request: ${JSON.stringify(req.request)}` : 'No request: pick by their taste.'];
	if (req.exclude?.length) parts.push(`Already on screen, leave these ids out: ${req.exclude.join(', ')}`);
	parts.push(req.count && req.books.length ? `Pick up to ${req.count}.` : 'Pick none.');
	parts.push(req.suggest ? `Suggest ${req.suggest} audiobooks the household does not have, fewer only when fewer fit.` : 'Suggest none.');
	return parts.join('\n');
}

/** Picks from the list only, each once, never excluded or already finished or in progress. */
export function cleanBookPicks(picks: BookPick[], req: BookPickRequest): BookPick[] {
	if (req.count === 0) return [];
	const open = new Set(req.books.filter((book) => book.status !== 'finished' && book.status !== 'listening').map((book) => book.id));
	const used = new Set(req.exclude ?? []);
	const result: BookPick[] = [];
	for (const pick of picks) {
		const id = pick.id.trim();
		if (!open.has(id) || used.has(id)) continue;
		used.add(id);
		result.push({ id, reason: pick.reason.trim() });
		if (result.length === req.count) break;
	}
	return result;
}

const key = (title: string, author: string) => `${title.toLowerCase().replace(/\W+/g, ' ').trim()}|${author.toLowerCase().trim()}`;

/** Suggestions up to the number asked, each once, never a book already in the library. */
export function cleanBookSuggestions(suggestions: BookSuggestion[], req: BookPickRequest): BookSuggestion[] {
	const owned = new Set(req.books.map((book) => key(book.title, book.author ?? '')));
	const ownedTitles = new Set(req.books.map((book) => key(book.title, '')));
	const used = new Set<string>();
	const result: BookSuggestion[] = [];
	for (const suggestion of suggestions) {
		if (result.length === req.suggest) break;
		const title = suggestion.title.trim();
		const author = suggestion.author.trim();
		const id = key(title, author);
		if (!title || !author || used.has(id) || owned.has(id) || ownedTitles.has(key(title, ''))) continue;
		used.add(id);
		result.push({ title, author, year: suggestion.year, reason: suggestion.reason.trim() });
	}
	return result;
}

export async function pickBooks(client: Anthropic, model: string, req: BookPickRequest): Promise<BookPickOutcome> {
	const { result, usage } = await askClaude(client, model, BOOKS_SYSTEM, BookPickResult, booksLibraryText(req), booksRequestText(req));
	return { picks: cleanBookPicks(result.picks, req), suggestions: cleanBookSuggestions(result.suggestions, req), usage };
}

/** One question to Claude, the library cached: also for music picks (`src/music.ts`). */
export async function askClaude<T extends z.ZodType>(
	client: Anthropic,
	model: string,
	system: string,
	shape: T,
	library: string,
	request: string,
): Promise<{ result: z.infer<T>; usage: PickOutcome['usage'] }> {
	const response = await client.messages
		.parse({
			model,
			max_tokens: 4096,
			system,
			output_config: { effort: 'low', format: zodOutputFormat(shape) },
			messages: [
				{
					role: 'user',
					content: [
						{ type: 'text', text: library, cache_control: { type: 'ephemeral' } },
						{ type: 'text', text: request },
					],
				},
			],
		})
		.catch((error: unknown) => {
			throw new PickError(describe(error));
		});
	const paid = { by: model, usage: response.usage };
	if (response.stop_reason === 'refusal') throw new PickError('Claude declined that request.', 502, paid);
	const result = response.parsed_output;
	if (!result) throw new PickError(`Claude's answer was cut off (${response.stop_reason}).`, 502, paid);
	return { result, usage: response.usage };
}

function describe(error: unknown): string {
	if (error instanceof Anthropic.APIError) {
		if (error.status === 401 || error.status === 403) return "Athena's Anthropic API key was rejected.";
		if (error.status === 429) return 'Claude is rate limiting Athena. Try again in a minute.';
		if (error.status && error.status >= 500) return 'Claude is busy. Try again.';
		return `Claude returned an error (${error.status ?? 'no status'}): ${error.message}`;
	}
	return error instanceof Error ? error.message : String(error);
}
