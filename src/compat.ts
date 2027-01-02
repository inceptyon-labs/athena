import { z } from 'zod';
import {
	type AI,
	cleanMinimums,
	cleanPicks,
	cleanSuggestions,
	discoverText,
	libraryText,
	PickError,
	type PickOutcome,
	PickResult,
	requestText,
	SYSTEM,
	type TitlesOutcome,
} from './pick';
import {
	BookPickResult,
	BOOKS_JSON_SHAPE,
	BOOKS_SYSTEM,
	booksLibraryText,
	booksRequestText,
	cleanBookPicks,
	cleanBookSuggestions,
} from './books';
import {
	cleanMusicPicks,
	cleanMusicSuggestions,
	cleanPlaylist,
	MUSIC_JSON_SHAPE,
	MUSIC_SYSTEM,
	MusicPickResult,
	MusicPlaylistResult,
	musicLibraryText,
	musicRequestText,
	PLAYLIST_JSON_SHAPE,
	PLAYLIST_SYSTEM,
	playlistRequestText,
	playlistSongsText,
} from './music';
import type { Provider } from './providers';
import { cleanTitles, TITLES_SYSTEM, TitlesResult, titlesText } from './titles';

/**
 * Every provider but Anthropic, through the OpenAI-style Chat Completions API they all offer: OpenAI, Gemini, Grok,
 * DeepSeek, and local servers such as Ollama and LM Studio. Each caches a repeated prompt start by itself, so the
 * system text, the library and the recent list go first, in the same order as Claude's cached blocks.
 */

/** The answer's shape in words, for JSON mode and for local models that don't follow a schema. */
export const JSON_SHAPE = `Answer with only a JSON object in this shape, nothing before or after it:
{"minimums": {"critics": number or null, "audience": number or null, "imdb": number or null}, "picks": [{"id": "id from the library list", "reason": "..."}], "suggestions": [{"title": "...", "year": number or null, "discoverId": "id from the recent list, or null", "reason": "..."}]}`;

const { $schema: _, ...SCHEMA } = z.toJSONSchema(PickResult);
const { $schema: __, ...TITLES_SCHEMA } = z.toJSONSchema(TitlesResult);
const { $schema: ___, ...BOOKS_SCHEMA } = z.toJSONSchema(BookPickResult);
const { $schema: ____, ...MUSIC_SCHEMA } = z.toJSONSchema(MusicPickResult);
const { $schema: _____, ...PLAYLIST_SCHEMA } = z.toJSONSchema(MusicPlaylistResult);

interface Usage {
	prompt_tokens?: number;
	completion_tokens?: number;
	prompt_tokens_details?: { cached_tokens?: number | null } | null;
	/** DeepSeek's name for cached prompt tokens. */
	prompt_cache_hit_tokens?: number;
}

interface Completion {
	choices?: { finish_reason?: string; message?: { content?: string | null; refusal?: string | null } }[];
	usage?: Usage;
}

export interface CompatOptions {
	/** Null for a local server that takes none. */
	key: string | null;
	/** The API's base, such as https://api.openai.com/v1. */
	base: string;
	fetcher?: typeof fetch;
}

/** Their prompt tokens include the cached ones; Claude's don't, and the log and prices follow Claude's. */
function tokens(usage: Usage | undefined): PickOutcome['usage'] {
	const prompt = usage?.prompt_tokens ?? 0;
	const cached = usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? 0;
	return {
		input_tokens: Math.max(0, prompt - cached),
		output_tokens: usage?.completion_tokens ?? 0,
		cache_read_input_tokens: cached,
		cache_creation_input_tokens: 0,
	};
}

/** The JSON in an answer, past any thinking a local model wrote first or a code fence around it. */
export function answerJSON(content: string): unknown {
	const text = content.replace(/<think>[\s\S]*?<\/think>/g, '');
	const start = text.indexOf('{');
	const end = text.lastIndexOf('}');
	if (start < 0 || end < start) throw new Error('no JSON object');
	return JSON.parse(text.slice(start, end + 1));
}

function headers(key: string | null): Record<string, string> {
	return { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) };
}

/** What went wrong, in words Ithaca can show. */
function failure(provider: Provider, status: number, body: string): string {
	const brand = provider.brand;
	if (status === 401 || status === 403) return `Athena's ${provider.name} API key was rejected.`;
	if (status === 429) return `${brand} is rate limiting Athena. Try again in a minute.`;
	if (status >= 500) return `${brand} is busy. Try again.`;
	let detail = body;
	try {
		detail = (JSON.parse(body) as { error?: { message?: string } }).error?.message ?? body;
	} catch {}
	return `${brand} returned an error (${status}): ${detail.slice(0, 200)}`;
}

export function compat(provider: Provider, model: string, options: CompatOptions): AI {
	const fetcher = options.fetcher ?? fetch;
	const local = provider.id === 'local';
	const effort = provider.models.find((candidate) => candidate.id === model)?.effort;
	const by = local ? `local:${model}` : model;

	/**
	 * One Chat Completions request, retried once, and its answer's JSON with what it cost. Throws a PickError when it
	 * fails, or when the answer was paid for but can't be used.
	 */
	async function complete(
		messages: { role: string; content: string }[],
		schema: { name: string; schema: unknown },
		timeout: number,
	): Promise<{ json: unknown; paid: { by: string; usage: PickOutcome['usage'] } }> {
		const body = {
			model,
			messages,
			response_format:
				provider.json === 'object' ? { type: 'json_object' } : { type: 'json_schema', json_schema: { name: schema.name, strict: true, schema: schema.schema } },
			// Thinking counts toward the cap with most of them.
			...(provider.cap ? { [provider.cap]: 8192 } : {}),
			...(effort ? { reasoning_effort: effort } : {}),
		};
		let response: Response | null = null;
		// One retry, as with Claude: a viewer is waiting on the other end.
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				response = await fetcher(`${options.base}/chat/completions`, {
					method: 'POST',
					headers: headers(options.key),
					body: JSON.stringify(body),
					signal: AbortSignal.timeout(timeout),
				});
			} catch (error) {
				if (attempt === 0 && !local && !(error instanceof DOMException && error.name === 'TimeoutError')) continue;
				throw new PickError(local ? "Athena couldn't reach its local model." : `Athena couldn't reach ${provider.brand}. Try again.`);
			}
			if (attempt === 0 && (response.status === 429 || response.status >= 500)) continue;
			break;
		}
		if (!response) throw new PickError(`Athena couldn't reach ${provider.brand}. Try again.`);
		if (!response.ok) throw new PickError(failure(provider, response.status, await response.text()));
		const completion = (await response.json()) as Completion;
		const choice = completion.choices?.[0];
		const paid = { by, usage: tokens(completion.usage) };
		if (choice?.message?.refusal) throw new PickError(`${provider.brand} declined that request.`, 502, paid);
		if (choice?.finish_reason === 'length') throw new PickError(`${provider.brand}'s answer was cut off.`, 502, paid);
		try {
			return { json: answerJSON(choice?.message?.content ?? ''), paid };
		} catch {
			throw new PickError(`${provider.brand}'s answer wasn't the JSON Athena asked for.`, 502, paid);
		}
	}

	return {
		by,
		async pick(req) {
			const discover = discoverText(req);
			const { json, paid } = await complete(
				[
					{ role: 'system', content: `${SYSTEM}\n\n${JSON_SHAPE}` },
					{ role: 'user', content: [libraryText(req), discover, requestText(req)].filter(Boolean).join('\n\n') },
				],
				{ name: 'picks', schema: SCHEMA },
				// A local model on modest hardware takes a while to read a whole library.
				local ? 120_000 : 45_000,
			);
			const parsed = PickResult.safeParse(json);
			if (!parsed.success) throw new PickError(`${provider.brand}'s answer wasn't the JSON Athena asked for.`, 502, paid);
			return {
				picks: cleanPicks(parsed.data.picks, req),
				suggestions: cleanSuggestions(parsed.data.suggestions, req),
				minimums: cleanMinimums(parsed.data.minimums),
				usage: paid.usage,
			};
		},
		async books(req) {
			const { json, paid } = await complete(
				[
					{ role: 'system', content: `${BOOKS_SYSTEM}\n\n${BOOKS_JSON_SHAPE}` },
					{ role: 'user', content: `${booksLibraryText(req)}\n\n${booksRequestText(req)}` },
				],
				{ name: 'books', schema: BOOKS_SCHEMA },
				local ? 120_000 : 45_000,
			);
			const parsed = BookPickResult.safeParse(json);
			if (!parsed.success) throw new PickError(`${provider.brand}'s answer wasn't the JSON Athena asked for.`, 502, paid);
			return {
				picks: cleanBookPicks(parsed.data.picks, req),
				suggestions: cleanBookSuggestions(parsed.data.suggestions, req),
				usage: paid.usage,
			};
		},
		async music(req) {
			const { json, paid } = await complete(
				[
					{ role: 'system', content: `${MUSIC_SYSTEM}\n\n${MUSIC_JSON_SHAPE}` },
					{ role: 'user', content: `${musicLibraryText(req)}\n\n${musicRequestText(req)}` },
				],
				{ name: 'music', schema: MUSIC_SCHEMA },
				local ? 120_000 : 45_000,
			);
			const parsed = MusicPickResult.safeParse(json);
			if (!parsed.success) throw new PickError(`${provider.brand}'s answer wasn't the JSON Athena asked for.`, 502, paid);
			return {
				picks: cleanMusicPicks(parsed.data.picks, req),
				suggestions: cleanMusicSuggestions(parsed.data.suggestions, req),
				usage: paid.usage,
			};
		},
		async playlist(req) {
			const { json, paid } = await complete(
				[
					{ role: 'system', content: `${PLAYLIST_SYSTEM}\n\n${PLAYLIST_JSON_SHAPE}` },
					{ role: 'user', content: `${playlistSongsText(req)}\n\n${playlistRequestText(req)}` },
				],
				{ name: 'playlist', schema: PLAYLIST_SCHEMA },
				local ? 120_000 : 45_000,
			);
			const parsed = MusicPlaylistResult.safeParse(json);
			if (!parsed.success) throw new PickError(`${provider.brand}'s answer wasn't the JSON Athena asked for.`, 502, paid);
			return { ...cleanPlaylist(parsed.data, req), usage: paid.usage };
		},
		async titles(req): Promise<TitlesOutcome> {
			const { json, paid } = await complete(
				[
					{ role: 'system', content: TITLES_SYSTEM },
					{ role: 'user', content: titlesText(req) },
				],
				{ name: 'titles', schema: TITLES_SCHEMA },
				// Nobody is waiting on it.
				180_000,
			);
			const parsed = TitlesResult.safeParse(json);
			if (!parsed.success) throw new PickError(`${provider.brand}'s answer wasn't the JSON Athena asked for.`, 502, paid);
			const cleaned = cleanTitles(parsed.data.titles, req.chapters.length);
			if (!cleaned)
				throw new PickError(`${provider.brand} gave ${parsed.data.titles.length} titles for ${req.chapters.length} chapters.`, 502, paid);
			return { titles: cleaned, usage: paid.usage };
		},
	};
}

/**
 * The models a key or a local server offers, for Settings' Test button, or "rejected" when the key isn't taken.
 * Throws when the server can't be reached.
 */
export async function listModels(base: string, key: string | null, fetcher: typeof fetch = fetch): Promise<string[] | 'rejected'> {
	const response = await fetcher(`${base}/models`, { headers: headers(key), signal: AbortSignal.timeout(8000) });
	// Gemini answers a bad key with 400.
	if (response.status === 400 || response.status === 401 || response.status === 403) return 'rejected';
	if (!response.ok) throw new Error(`answered ${response.status}`);
	const body = (await response.json()) as { data?: { id?: string }[] };
	return (body.data ?? []).map((entry) => (entry.id ?? '').replace(/^models\//, '')).filter(Boolean);
}
