import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, test } from 'bun:test';
import { compat } from '../src/compat';
import {
	cleanMusicPicks,
	cleanMusicSuggestions,
	cleanPlaylist,
	MUSIC_SYSTEM,
	MusicPickRequest,
	MusicPlaylistRequest,
	makePlaylist,
	musicLibraryText,
	musicRequestText,
	PLAYLIST_SYSTEM,
	pickMusic,
	playlistRequestText,
	playlistSongsText,
} from '../src/music';
import type { AI } from '../src/pick';
import { providerOf } from '../src/providers';
import { createApp, type Gate } from '../src/server';
import { Usage } from '../src/usage';

const request = MusicPickRequest.parse({
	count: 2,
	albums: [
		{ id: 'a1', title: 'Night Ferry', year: 1998, artist: 'The Lamplighters', genres: ['Trip Hop'], plays: 42, liked: true },
		{ id: 'a2', title: 'Salt Maps', artist: 'Juno Vale' },
		{ id: 'a3', title: 'Glass Weather', artist: 'Juno Vale' },
	],
	taste: { artists: ['The Lamplighters'], songs: ['Harbor Song by The Lamplighters'] },
	exclude: ['a3'],
	skip: ['Paper Moons by Old Harbor', 'Bee Season by Led by Lamps'],
	suggest: 2,
});

describe('music prompt', () => {
	test('one line per album', () => {
		const text = musicLibraryText(request);
		expect(text).toContain('a1 | Night Ferry (1998) | The Lamplighters | Trip Hop\n');
		expect(text).toContain('a2 | Salt Maps | Juno Vale | ');
	});

	test('what this listener plays and what changes with each request stay out of the cached part', () => {
		expect(musicRequestText(request)).toBe(
			'What this listener plays:\nPlays most: The Lamplighters\nLiked songs: Harbor Song by The Lamplighters\nPlays per album id: a1 42 liked\n\n' +
				"No request: pick by their taste.\nLeave these ids out: a3\nDon't suggest: Paper Moons by Old Harbor; Bee Season by Led by Lamps\nPick up to 2.\n" +
				'Suggest 2 albums the household does not have, fewer only when fewer fit.',
		);
		expect(musicRequestText({ ...request, request: 'for cooking', suggest: 0 })).toContain('Request: "for cooking"');
		const played = request.albums.map((album) => ({ ...album, plays: 99, liked: true }));
		expect(musicLibraryText({ ...request, albums: played, taste: undefined, request: 'for cooking', exclude: [], skip: [] })).toBe(musicLibraryText(request));
	});
});

describe('music answers', () => {
	test('picks only from the list, each once, never excluded ones', () => {
		const picks = cleanMusicPicks(
			[
				{ id: 'a3', reason: 'excluded' },
				{ id: 'nope', reason: 'not in the library' },
				{ id: ' a2 ', reason: ' Slow and smoky like The Lamplighters. ' },
				{ id: 'a2', reason: 'twice' },
			],
			request,
		);
		expect(picks).toEqual([{ id: 'a2', reason: 'Slow and smoky like The Lamplighters.' }]);
	});

	test('suggestions skip albums the library has in any edition, and ones to be skipped', () => {
		const suggestions = cleanMusicSuggestions(
			[
				{ title: 'Night Ferry (Deluxe Edition)', artist: 'Lamplighters', year: 1998, reason: 'owned' },
				{ title: 'Salt Maps (2019 Mix)', artist: 'Juno Vale', year: 2019, reason: 'owned' },
				{ title: 'Paper Moons', artist: 'Old Harbor', year: 2001, reason: 'skipped' },
				{ title: 'Bee Season', artist: 'Led by Lamps', year: 2001, reason: 'skipped' },
				{ title: 'Nameless', artist: 'Anyone', year: 2001, reason: 'owned, though Plex has no artist for it' },
				{ title: 'Low Tide', artist: 'Old Harbor', year: 2003, reason: 'Same smoky sound.' },
				{ title: 'Low Tide', artist: 'Old Harbor', year: 2003, reason: 'twice' },
				{ title: 'No Artist', artist: '', year: null, reason: 'no artist' },
				{ title: 'Night Ferry', artist: 'Someone Else', year: null, reason: 'Another album with that name.' },
				{ title: 'Third', artist: 'Someone', year: null, reason: 'past the count' },
			],
			{ ...request, albums: [...request.albums, { id: 'a4', title: 'Nameless' }] },
		);
		expect(suggestions.map((suggestion) => `${suggestion.title} by ${suggestion.artist}`)).toEqual(['Low Tide by Old Harbor', 'Night Ferry by Someone Else']);
	});
});

describe('models', () => {
	const answer = {
		picks: [{ id: 'a2', reason: 'Fits.' }],
		suggestions: [{ title: 'Low Tide', artist: 'Old Harbor', year: 2003, reason: 'Same smoky sound.' }],
	};

	test('Claude gets the library as the cached part and the rest after it', async () => {
		let sent: Anthropic.MessageCreateParams | undefined;
		const client = {
			messages: {
				parse: async (params: Anthropic.MessageCreateParams) => {
					sent = params;
					return { stop_reason: 'end_turn', parsed_output: answer, usage: { input_tokens: 1, output_tokens: 1 } };
				},
			},
		} as unknown as Anthropic;
		expect(await pickMusic(client, 'claude-test', request)).toMatchObject(answer);
		expect(sent?.system).toBe(MUSIC_SYSTEM);
		expect(sent?.messages[0]?.content).toEqual([
			{ type: 'text', text: musicLibraryText(request), cache_control: { type: 'ephemeral' } },
			{ type: 'text', text: musicRequestText(request) },
		]);
	});

	test('the other providers get the music prompt and schema', async () => {
		let sent: { messages: { content: string }[]; response_format: { json_schema: { name: string; schema: object } } } | undefined;
		const fetcher = (async (_: unknown, init?: RequestInit) => {
			sent = JSON.parse(String(init?.body));
			return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(answer) } }], usage: {} });
		}) as typeof fetch;
		const ai = compat(providerOf('openai'), 'gpt-6.2-sol', { key: 'k', base: 'https://api.openai.com/v1', fetcher });
		expect(await ai.music?.(request)).toMatchObject(answer);
		expect(sent?.messages[0]?.content.startsWith(MUSIC_SYSTEM)).toBe(true);
		expect(sent?.messages[1]?.content.startsWith(musicLibraryText(request))).toBe(true);
		expect(sent?.response_format.json_schema.name).toBe('music');
		expect(JSON.stringify(sent?.response_format.json_schema.schema)).toContain('"artist"');
	});
});

describe('POST /v1/music', () => {
	const music: AI['music'] = async (req) => ({
		picks: cleanMusicPicks([{ id: 'a2', reason: 'Fits.' }], req),
		suggestions: [],
		usage: { input_tokens: 10, output_tokens: 5 },
	});
	const ai: AI = { by: 'test', pick: async () => Promise.reject(new Error('unused')), music };
	const gate: Gate = {
		machineIdentifier: async () => 'server-1',
		viewer: async (token) => {
			if (token === 'broken') throw new Error('plex.tv answered 500');
			return token === 'listener-token' ? { id: '7', name: 'Sam', owner: false } : null;
		},
	};
	const post = (app: ReturnType<typeof createApp>, token: string | null, body: unknown = { count: 2, albums: [{ id: 'a2', title: 'Salt Maps' }] }) =>
		app.request('/v1/music', {
			method: 'POST',
			body: JSON.stringify(body),
			headers: { 'content-type': 'application/json', ...(token ? { 'X-Plex-Token': token } : {}) },
		});
	const app = createApp({ ai, provider: 'anthropic', model: 'test', gate });

	test("sends nothing to an AI service the listener didn't agree to", async () => {
		const ask = (provider: string) =>
			app.request('/v1/music', {
				method: 'POST',
				body: JSON.stringify({ count: 2, albums: [{ id: 'a2', title: 'Salt Maps' }] }),
				headers: { 'content-type': 'application/json', 'X-Plex-Token': 'listener-token', 'X-AI-Provider': provider },
			});
		expect((await ask('gemini')).status).toBe(409);
		expect((await ask('anthropic')).status).toBe(200);
	});

	test('answers someone with access to the Plex server', async () => {
		const response = await post(app, 'listener-token');
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ picks: [{ id: 'a2', reason: 'Fits.' }], suggestions: [] });
	});

	test('turns everyone else away, and says when Plex could not be asked', async () => {
		expect((await post(app, 'someone-else')).status).toBe(401);
		expect((await post(app, null)).status).toBe(401);
		expect((await post(app, 'broken')).status).toBe(502);
	});

	test('every request counts toward the daily limit, even the same one twice', async () => {
		const usage = new Usage(':memory:');
		const limited = createApp({ ai, provider: 'anthropic', model: 'test', gate, usage, dailyLimit: 1 });
		expect((await post(limited, 'listener-token')).status).toBe(200);
		expect((await post(limited, 'listener-token')).status).toBe(429);
	});

	test('a request with nothing to pick from or suggest is refused', async () => {
		expect((await post(app, 'listener-token', { albums: [] })).status).toBe(400);
	});

	test('says so until Plex and a model are set up', async () => {
		expect((await post(createApp({ ai, provider: 'anthropic', model: 'test', gate: null }), 'listener-token')).status).toBe(503);
		expect((await post(createApp({ ai: null, provider: 'anthropic', model: 'test', gate }), 'listener-token')).status).toBe(503);
	});

	test('the health check says whether album picks work', async () => {
		expect((await (await app.request('/healthz')).json()).music).toBe(true);
		expect((await (await createApp({ ai: null, provider: 'anthropic', model: 'test', gate }).request('/healthz')).json()).music).toBe(false);
	});
});

describe('a playlist from a sentence', () => {
	const wish = MusicPlaylistRequest.parse({
		request: 'rainy morning',
		count: 2,
		songs: [
			{ id: 's1', title: 'Harbor Song', artist: 'The Lamplighters', album: 'Night Ferry', year: 1998, genres: ['Trip Hop'], seconds: 245.4, plays: 4, liked: true },
			{ id: 's2', title: 'Salt |\nWater', artist: 'Juno Vale' },
			{ id: 's3', title: 'Glass', artist: 'Juno Vale', album: 'Glass Weather' },
		],
	});

	test('what this listener plays stays out of the cached part', () => {
		expect(playlistSongsText(wish)).toContain('s1 | Harbor Song | The Lamplighters | Night Ferry (1998) | Trip Hop | 4:05\ns2 | Salt Water | Juno Vale |  |  | \n');
		expect(playlistRequestText(wish)).toBe('Plays per song id: s1 4 liked\n\nRequest: "rainy morning"\nChoose at most 2.');
		expect(playlistSongsText({ ...wish, songs: wish.songs.map((song) => ({ ...song, plays: 9, liked: true })) })).toBe(playlistSongsText(wish));
	});

	test('songs only from the list, each once, up to the count, and always a title', () => {
		expect(cleanPlaylist({ title: ' ', songs: ['nope', ' s3 ', 's3', 's1', 's2'] }, wish)).toEqual({ title: 'rainy morning', songs: ['s3', 's1'] });
	});

	const answer = { title: 'Rain Delay', songs: ['s3', 'nope', 's1'] };

	test('Claude and the other providers get the same prompt', async () => {
		let sent: Anthropic.MessageCreateParams | undefined;
		const client = {
			messages: {
				parse: async (params: Anthropic.MessageCreateParams) => {
					sent = params;
					return { stop_reason: 'end_turn', parsed_output: answer, usage: { input_tokens: 1, output_tokens: 1 } };
				},
			},
		} as unknown as Anthropic;
		expect(await makePlaylist(client, 'claude-test', wish)).toMatchObject({ title: 'Rain Delay', songs: ['s3', 's1'] });
		expect(sent?.system).toBe(PLAYLIST_SYSTEM);
		let body: { messages: { content: string }[]; response_format: { json_schema: { name: string } } } | undefined;
		const fetcher = (async (_: unknown, init?: RequestInit) => {
			body = JSON.parse(String(init?.body));
			return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(answer) } }], usage: {} });
		}) as typeof fetch;
		const ai = compat(providerOf('openai'), 'gpt-6.2-sol', { key: 'k', base: 'https://api.openai.com/v1', fetcher });
		expect(await ai.playlist?.(wish)).toMatchObject({ title: 'Rain Delay', songs: ['s3', 's1'] });
		expect(body?.messages[0]?.content.startsWith(PLAYLIST_SYSTEM)).toBe(true);
		expect(body?.messages[1]?.content).toBe(`${playlistSongsText(wish)}\n\n${playlistRequestText(wish)}`);
		expect(body?.response_format.json_schema.name).toBe('playlist');
	});

	test('POST /v1/music/playlist answers the same people, and counts', async () => {
		const usage = new Usage(':memory:');
		const ai: AI = {
			by: 'test',
			pick: async () => Promise.reject(new Error('unused')),
			playlist: async (req) => ({ ...cleanPlaylist(answer, req), usage: { input_tokens: 10, output_tokens: 5 } }),
		};
		const gate: Gate = { machineIdentifier: async () => 'server-1', viewer: async (token) => (token === 'listener-token' ? { id: '7', name: 'Sam', owner: false } : null) };
		const app = createApp({ ai, provider: 'anthropic', model: 'test', gate, usage, dailyLimit: 1 });
		const post = (headers: Record<string, string>, body: unknown = wish) =>
			app.request('/v1/music/playlist', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
		expect((await post({})).status).toBe(401);
		expect((await post({ 'X-Plex-Token': 'listener-token', 'X-AI-Provider': 'gemini' })).status).toBe(409);
		expect((await post({ 'X-Plex-Token': 'listener-token' }, { ...wish, request: ' ' })).status).toBe(400);
		const response = await post({ 'X-Plex-Token': 'listener-token' });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ title: 'Rain Delay', songs: ['s3', 's1'] });
		expect((await post({ 'X-Plex-Token': 'listener-token' })).status).toBe(429);
		expect((await (await app.request('/healthz')).json()).playlists).toBe(true);
	});
});
