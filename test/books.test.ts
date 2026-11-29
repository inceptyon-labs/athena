import { describe, expect, test } from 'bun:test';
import { Audiobookshelf } from '../src/abs';
import { BookPickRequest, booksLibraryText, booksRequestText, cleanBookPicks, cleanBookSuggestions } from '../src/books';
import type { AI } from '../src/pick';
import { createApp } from '../src/server';

const request = BookPickRequest.parse({
	count: 2,
	books: [
		{
			id: 'b1',
			title: 'Project Hail Mary',
			year: 2021,
			author: 'Andy Weir',
			narrator: 'Ray Porter',
			genres: ['Science Fiction'],
			hours: 16.17,
			rating: 4.8,
			status: 'finished',
			liked: true,
		},
		{ id: 'b2', title: 'The Martian', author: 'Andy Weir', series: 'None' },
		{ id: 'b3', title: 'Dungeon Crawler Carl', author: 'Matt Dinniman', series: 'Dungeon Crawler Carl #1', status: 'listening' },
		{ id: 'b4', title: 'Red Rising', author: 'Pierce Brown' },
	],
	taste: { liked: ['Project Hail Mary by Andy Weir'], listening: ['Dungeon Crawler Carl'] },
	exclude: ['b4'],
	suggest: 2,
});

describe('book prompt', () => {
	test('one line per book with its history, then the taste that is known', () => {
		const text = booksLibraryText(request);
		expect(text).toContain(
			'b1 | Project Hail Mary (2021) | Andy Weir | read by Ray Porter |  | Science Fiction | 16.2 h | Audible 4.8 | finished, liked',
		);
		expect(text).toContain('b2 | The Martian | Andy Weir |  | None |  |  |  | ');
		expect(text).toContain('Liked: Project Hail Mary by Andy Weir\nListening to: Dungeon Crawler Carl');
		expect(text).not.toContain('Finished lately');
	});

	test('no request asks for picks by taste', () => {
		expect(booksRequestText(request)).toBe(
			'No request: pick by their taste.\nAlready on screen, leave these ids out: b4\nPick up to 2.\n' +
				'Suggest 2 audiobooks the household does not have, fewer only when fewer fit.',
		);
		expect(booksRequestText({ ...request, request: 'short and funny', suggest: 0 })).toContain('Request: "short and funny"');
	});
});

describe('book answers', () => {
	test('picks only open books from the list, each once, never excluded ones', () => {
		const picks = cleanBookPicks(
			[
				{ id: 'b1', reason: 'finished already' },
				{ id: 'b3', reason: 'listening now' },
				{ id: 'b4', reason: 'excluded' },
				{ id: 'nope', reason: 'not in the library' },
				{ id: ' b2 ', reason: ' Same author, same humor. ' },
				{ id: 'b2', reason: 'twice' },
			],
			request,
		);
		expect(picks).toEqual([{ id: 'b2', reason: 'Same author, same humor.' }]);
	});

	test('suggestions skip books the library has, by title and author', () => {
		const suggestions = cleanBookSuggestions(
			[
				{ title: 'The Martian', author: 'Andy Weir', year: 2014, reason: 'owned' },
				{ title: 'Artemis', author: 'Andy Weir', year: 2017, reason: 'Moon heist from the same author.' },
				{ title: 'Artemis', author: 'Andy Weir', year: 2017, reason: 'twice' },
				{ title: 'Golden Son', author: '', year: null, reason: 'no author' },
				{ title: 'Bobiverse', author: 'Dennis E. Taylor', year: 2016, reason: 'Funny, smart space exploration.' },
				{ title: 'Third', author: 'Someone', year: null, reason: 'past the count' },
			],
			request,
		);
		expect(suggestions.map((suggestion) => suggestion.title)).toEqual(['Artemis', 'Bobiverse']);
	});
});

describe('POST /v1/books', () => {
	const books: AI['books'] = async (req) => ({
		picks: cleanBookPicks([{ id: 'b2', reason: 'Next from a liked author.' }], req),
		suggestions: [],
		usage: { input_tokens: 10, output_tokens: 5 },
	});
	const ai: AI = { by: 'test', pick: async () => Promise.reject(new Error('unused')), books };
	const absFetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
		const auth = new Headers(init?.headers).get('Authorization');
		if (auth === 'Bearer listener-token') return Response.json({ id: 'u1', username: 'sam', type: 'user' });
		return new Response('Unauthorized', { status: 401 });
	}) as typeof fetch;
	const abs = new Audiobookshelf('http://abs.test', 'owner-key', absFetcher);
	const post = (app: ReturnType<typeof createApp>, token: string | null) =>
		app.request('/v1/books', {
			method: 'POST',
			body: JSON.stringify({ count: 2, books: [{ id: 'b2', title: 'The Martian' }] }),
			headers: { 'content-type': 'application/json', ...(token ? { 'X-Audiobookshelf-Token': token } : {}) },
		});

	test('answers someone Audiobookshelf knows', async () => {
		const response = await post(createApp({ ai, provider: 'anthropic', model: 'test', abs }), 'listener-token');
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ picks: [{ id: 'b2', reason: 'Next from a liked author.' }], suggestions: [] });
	});

	test('turns away a token Audiobookshelf rejects, and a request without one', async () => {
		const app = createApp({ ai, provider: 'anthropic', model: 'test', abs });
		expect((await post(app, 'someone-else')).status).toBe(401);
		expect((await post(app, null)).status).toBe(401);
	});

	test('says so until Audiobookshelf is connected', async () => {
		const response = await post(createApp({ ai, provider: 'anthropic', model: 'test', abs: null }), 'listener-token');
		expect(response.status).toBe(503);
	});

	test('the health check says whether book picks work', async () => {
		const ready = await (await createApp({ ai, provider: 'anthropic', model: 'test', abs }).request('/healthz')).json();
		const notYet = await (await createApp({ ai, provider: 'anthropic', model: 'test', abs: null }).request('/healthz')).json();
		expect(ready.books).toBe(true);
		expect(notYet.books).toBe(false);
	});
});
