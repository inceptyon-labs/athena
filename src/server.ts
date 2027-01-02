import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { BookPickRequest } from './books';
import { pickWithJev } from './jev';
import { log, warn } from './log';
import { MusicPickRequest, MusicPlaylistRequest } from './music';
import { type AI, PickError, PickRequest, type PickOutcome } from './pick';
import type { Viewer } from './plex';
import type { ProviderId } from './providers';
import { cost } from './prices';
import type { Usage } from './usage';

/** Checks callers against the Plex server. */
export interface Gate {
	machineIdentifier(): Promise<string | null>;
	viewer(token: string): Promise<Viewer | null>;
	/** Whether a viewer's token for the Plex server is enough, not only an account token. */
	acceptsServerTokens?(): boolean;
}

/** Read on every request, so settings saved in the browser apply at once. */
export interface Deps {
	/** The model that answers suggestions, and library picks without Jev. Null until it is set up. */
	ai: AI | null;
	/** What the owner chose, for the health check, even before it is set up. */
	provider: ProviderId;
	model: string;
	/** TypeSafe's key. With it, library picks go to Jev and only suggestions to Claude. */
	jevKey?: string | null;
	/** Null until a Plex server is chosen; until then Athena answers no one. */
	gate?: Gate | null;
	/** Describe Its a day for each person except the server's owner. */
	dailyLimit?: number | null;
	/** The owner's name, for the message past the daily limit. */
	ownerName?: string | null;
	/** Where requests are logged for the status page and the daily limit. */
	usage?: Usage | null;
	/** Replaced in tests. */
	pickWithJev?: (key: string, req: PickRequest) => Promise<PickOutcome>;
	/** Audiobookshelf, which says whose a Siren token is. Null until the owner connects it. */
	abs?: { listener(token: string): Promise<Viewer | null> } | null;
}

const NO_USAGE: PickOutcome['usage'] = { input_tokens: 0, output_tokens: 0 };

export function createApp(deps: Deps) {
	const app = new Hono();
	const runJev = deps.pickWithJev ?? pickWithJev;

	/** Jev for picks from the library; the chosen model for suggestions, and when Jev fails. */
	async function answer(req: PickRequest): Promise<{ outcome: PickOutcome; by: string }> {
		const { ai, jevKey } = deps;
		if (jevKey && req.suggest === 0) {
			try {
				return { outcome: await runJev(jevKey, req), by: 'jev' };
			} catch (error) {
				if (!ai) throw error;
				warn(`jev failed, asking ${ai.by}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		if (!ai) throw new PickError("Athena's AI model isn't set up yet.", 503);
		return { outcome: await ai.pick(req), by: ai.by };
	}

	/** Reads the request, counts it against the daily limit, asks the model and logs what came of it: books and music. */
	async function picksFor<Req extends { request: string; suggest?: number }>(
		c: Context,
		who: Viewer,
		ask: {
			kind: string;
			/** Its name in the log. */
			called: string;
			/** What the log says when they typed nothing. */
			asked: string;
			by: string;
			shape: z.ZodType<Req>;
			size: (req: Req) => number;
			answer: (req: Req) => Promise<{ picks: unknown[]; suggestions: unknown[]; usage: PickOutcome['usage']; title?: string }>;
		},
	) {
		let body: unknown;
		try {
			body = await c.req.json();
		} catch {
			return c.json({ error: 'Expected a JSON body.' }, 400);
		}
		const parsed = ask.shape.safeParse(body);
		if (!parsed.success) return c.json({ error: z.prettifyError(parsed.error) }, 400);

		const req = parsed.data;
		const usage = deps.usage ?? null;
		const limit = who.owner ? null : (deps.dailyLimit ?? null);
		const asked = req.request || ask.asked;
		const id = usage ? usage.start({ viewerId: who.id, viewer: who.name, kind: ask.kind, request: asked }, limit) : 0;
		if (id === null) {
			const times = limit === 1 ? 'once' : `${limit} times`;
			const whose = deps.ownerName ? `${deps.ownerName}'s` : 'this';
			return c.json({ error: `You've asked for picks ${times} today on ${whose} Athena. It resets at midnight.` }, 429);
		}
		const started = Date.now();
		const finish = (status: number, by: string, tokens: PickOutcome['usage'], picks: number, suggestions: number, error: string | null) =>
			usage?.finish(id, {
				picks,
				suggestions,
				by,
				ms: Date.now() - started,
				status,
				error,
				inputTokens: tokens.input_tokens,
				outputTokens: tokens.output_tokens,
				cacheRead: tokens.cache_read_input_tokens ?? 0,
				cacheWrite: tokens.cache_creation_input_tokens ?? 0,
				cost: by ? cost(by, tokens) : 0,
			});
		try {
			const outcome = await ask.answer(req);
			finish(200, ask.by, outcome.usage, outcome.picks.length, outcome.suggestions.length, null);
			log(
				`${ask.called} ${JSON.stringify(asked)} from ${ask.size(req)}: ${outcome.picks.length}` +
					(req.suggest ? `, suggested ${outcome.suggestions.length}` : '') +
					` in ${Date.now() - started}ms by ${ask.by}`,
			);
			return c.json(outcome.title === undefined ? { picks: outcome.picks, suggestions: outcome.suggestions } : { title: outcome.title, songs: outcome.picks });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const status = error instanceof PickError ? error.status : 502;
			const paid = error instanceof PickError ? error.paid : undefined;
			finish(status, paid?.by ?? '', paid?.usage ?? NO_USAGE, 0, 0, message);
			warn(`${ask.called} ${JSON.stringify(asked)} failed after ${Date.now() - started}ms: ${message}`);
			return c.json({ error: message }, status);
		}
	}

	// `service` is how Ithaca recognizes Athena when it looks for it on the Plex server's address, `server` is the Plex
	// server whose token Ithaca sends, `serverTokens` says that token is enough for anyone it is shared with (without it,
	// only the owner's works, being their account token), and `provider` is where what the viewer types goes.
	app.get('/healthz', async (c) => {
		const gate = deps.gate ?? null;
		return c.json({
			ok: true,
			ready: gate !== null && (deps.ai !== null || Boolean(deps.jevKey)),
			model: deps.model,
			provider: deps.provider,
			jev: Boolean(deps.jevKey),
			service: 'athena',
			server: gate ? await gate.machineIdentifier() : null,
			serverTokens: gate?.acceptsServerTokens?.() ?? false,
			// Siren's book picks: Audiobookshelf connected and a model that answers them.
			books: Boolean(deps.abs && deps.ai?.books),
			// The music app's album picks: a Plex server chosen and a model that answers them.
			music: Boolean(gate && deps.ai?.music),
			// Playlists from a sentence. An app that finds no such field knows this Athena is too old for them.
			playlists: Boolean(gate && deps.ai?.playlist),
		});
	});

	// Siren's audiobook picks. The caller's own Audiobookshelf token says who they are; nothing else gets in.
	app.post('/v1/books', async (c) => {
		const abs = deps.abs ?? null;
		const ai = deps.ai;
		if (!abs) return c.json({ error: "Athena isn't connected to Audiobookshelf yet." }, 503);
		if (!ai?.books) return c.json({ error: "Athena's AI model isn't set up yet." }, 503);
		const token = c.req.header('X-Audiobookshelf-Token');
		let listener: Viewer | null = null;
		try {
			listener = token ? await abs.listener(token) : null;
		} catch (error) {
			warn(`audiobookshelf sign-in check failed: ${error instanceof Error ? error.message : String(error)}`);
			return c.json({ error: "Athena couldn't reach Audiobookshelf to check your sign-in. Try again in a minute." }, 502);
		}
		if (!listener) return c.json({ error: 'Athena only answers people signed in to its Audiobookshelf.' }, 401);
		return picksFor(c, listener, { kind: 'book', called: 'books', asked: 'next listen', by: ai.by, shape: BookPickRequest, size: (req) => req.books.length, answer: ai.books });
	});

	/** Lets someone with access to the Plex server in, by the same token check as Describe It, or says why not. */
	async function listener(c: Context): Promise<Viewer | Response> {
		const gate = deps.gate ?? null;
		if (!gate) return c.json({ error: "Athena isn't set up yet. Its owner finishes setting it up in a browser." }, 503);
		const token = c.req.header('X-Plex-Token');
		let viewer: Viewer | null = null;
		try {
			viewer = token ? await gate.viewer(token) : null;
		} catch (error) {
			warn(`plex sign-in check failed: ${error instanceof Error ? error.message : String(error)}`);
			return c.json({ error: "Athena couldn't reach Plex to check your sign-in. Try again in a minute." }, 502);
		}
		if (!viewer) return c.json({ error: 'Athena only answers people with access to its Plex server.' }, 401);
		// The listener said yes to one AI service. Their music doesn't go to another that was chosen since.
		const agreed = c.req.header('X-AI-Provider');
		if (agreed && agreed !== deps.provider) return c.json({ error: 'Athena uses another AI service now.' }, 409);
		return viewer;
	}

	// The music app's album picks.
	app.post('/v1/music', async (c) => {
		const viewer = await listener(c);
		if (viewer instanceof Response) return viewer;
		const ai = deps.ai;
		if (!ai?.music) return c.json({ error: "Athena's AI model isn't set up yet." }, 503);
		return picksFor(c, viewer, { kind: 'music', called: 'music', asked: 'what to play', by: ai.by, shape: MusicPickRequest, size: (req) => req.albums.length, answer: ai.music });
	});

	// The songs for a playlist someone describes in the music app.
	app.post('/v1/music/playlist', async (c) => {
		const viewer = await listener(c);
		if (viewer instanceof Response) return viewer;
		const ai = deps.ai;
		const make = ai?.playlist;
		if (!make) return c.json({ error: "Athena's AI model isn't set up yet." }, 503);
		return picksFor(c, viewer, {
			kind: 'music',
			called: 'playlist',
			asked: '',
			by: ai.by,
			shape: MusicPlaylistRequest,
			size: (req) => req.songs.length,
			answer: async (req) => {
				const { title, songs, usage } = await make(req);
				return { title, picks: songs, suggestions: [], usage };
			},
		});
	});

	app.post('/v1/pick', async (c) => {
		const gate = deps.gate ?? null;
		if (!gate) return c.json({ error: "Athena isn't set up yet. Its owner finishes setting it up in a browser." }, 503);
		const token = c.req.header('X-Plex-Token');
		let viewer: Viewer | null = null;
		try {
			viewer = token ? await gate.viewer(token) : null;
		} catch (error) {
			warn(`plex sign-in check failed: ${error instanceof Error ? error.message : String(error)}`);
			return c.json({ error: "Athena couldn't reach Plex to check your sign-in. Try again in a minute." }, 502);
		}
		if (!viewer) return c.json({ error: 'Athena only answers people with access to its Plex server.' }, 401);
		if (!deps.ai && !deps.jevKey) return c.json({ error: "Athena's AI model isn't set up yet." }, 503);
		let body: unknown;
		try {
			body = await c.req.json();
		} catch {
			return c.json({ error: 'Expected a JSON body.' }, 400);
		}
		const parsed = PickRequest.safeParse(body);
		if (!parsed.success) return c.json({ error: z.prettifyError(parsed.error) }, 400);

		const req = parsed.data;
		const usage = deps.usage ?? null;
		const limit = viewer.owner ? null : (deps.dailyLimit ?? null);
		// Logged before the model is asked, so requests sent at once can't all get in under the limit.
		const id = usage ? usage.start({ viewerId: viewer.id, viewer: viewer.name, kind: req.kind, request: req.request }, limit) : 0;
		if (id === null) {
			const times = limit === 1 ? 'once' : `${limit} times`;
			const whose = deps.ownerName ? `${deps.ownerName}'s` : 'this';
			return c.json({ error: `You've used Describe It ${times} today on ${whose} Athena. It resets at midnight.` }, 429);
		}
		const finish = (
			status: number,
			by: string,
			tokens: PickOutcome['usage'],
			answer: { picks: unknown[]; suggestions: unknown[] },
			ms: number,
			error: string | null,
		) =>
			usage?.finish(id, {
				picks: answer.picks.length,
				suggestions: answer.suggestions.length,
				by,
				ms,
				status,
				error,
				inputTokens: tokens.input_tokens,
				outputTokens: tokens.output_tokens,
				cacheRead: tokens.cache_read_input_tokens ?? 0,
				cacheWrite: tokens.cache_creation_input_tokens ?? 0,
				cost: by ? cost(by, tokens) : 0,
			});

		const started = Date.now();
		try {
			const { outcome, by } = await answer(req);
			const { picks, suggestions, minimums, usage: tokens } = outcome;
			finish(200, by, tokens, outcome, Date.now() - started, null);
			log(
				`pick ${req.kind} ${JSON.stringify(req.request)} from ${req.titles.length}: ${picks.length}` +
					(req.suggest ? `, suggested ${suggestions.length} from ${req.discover?.length ?? 0} recent` : '') +
					` in ${Date.now() - started}ms by ${by} ` +
					`(in ${tokens.input_tokens}, cache read ${tokens.cache_read_input_tokens ?? 0}, ` +
					`cache write ${tokens.cache_creation_input_tokens ?? 0}, out ${tokens.output_tokens})`,
			);
			return c.json({ picks, suggestions, minimums });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const status = error instanceof PickError ? error.status : 502;
			// A model that answered unusably was still paid for, so that counts like an answer.
			const paid = error instanceof PickError ? error.paid : undefined;
			finish(status, paid?.by ?? '', paid?.usage ?? NO_USAGE, { picks: [], suggestions: [] }, Date.now() - started, message);
			warn(`pick ${req.kind} ${JSON.stringify(req.request)} failed after ${Date.now() - started}ms: ${message}`);
			return c.json({ error: message }, status);
		}
	});

	return app;
}
