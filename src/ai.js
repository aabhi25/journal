'use strict';

const AnthropicSDK = require('@anthropic-ai/sdk');
const OpenAISDK = require('openai');

const Anthropic = AnthropicSDK.default || AnthropicSDK;
const OpenAI = OpenAISDK.default || OpenAISDK;

/** Providers the superadmin can choose from, with the models offered for each. */
const PROVIDERS = {
  claude: {
    label: 'Claude (Anthropic)',
    keyHint: 'Starts with sk-ant-. Create one at platform.claude.com → API keys.',
    defaultModel: 'claude-opus-5-5',
    models: [
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (best writing, recommended)' },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (faster, lower cost)' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (fastest, lowest cost)' },
    ],
  },
  openai: {
    label: 'OpenAI',
    keyHint: 'Starts with sk-. Create one at platform.openai.com → API keys.',
    defaultModel: 'gpt-6.3-astra',
    models: null, // free text: OpenAI's model names change often
  },
};

// Claude models that accept server-side fallbacks when a request is declined.
const CLAUDE_FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-fable-5-1']);

const MAX_PHOTOS = 24;
const MAX_PAGES = 12;

class AiError extends Error {}

/** JSON schema for the book the model writes. */
const BOOK_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'Book title, at most 60 characters.' },
    subtitle: { type: 'string', description: 'A short, warm subtitle, at most 90 characters.' },
    pages: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          page: { type: 'integer', description: 'The page number given in the request.' },
          title: { type: 'string', description: 'Page title, at most 50 characters.' },
          story: { type: 'string', description: 'Two to four sentences, written to be read aloud.' },
        },
        required: ['page', 'title', 'story'],
        additionalProperties: false,
      },
    },
  },
  required: ['title', 'subtitle', 'pages'],
  additionalProperties: false,
};

const SYSTEM_PROMPT = `You write the words for family memory books: printed keepsakes that parents make from photos of their children and read together for years.

For each page you get one to three photos, the date they were taken, and often the child's name and age that day. Look closely at the photos and write what a loving parent might write: specific to what is actually visible (the place, the expression, what the child is doing), warm, simple and sincere. Mention the age naturally when it adds something. Vary how pages open.

Do not invent names, events, places or facts you cannot see or were not told. If something is unclear, describe the feeling of the moment rather than guessing. Never comment on the photo quality and never mention that you are an AI. Use plain language a grandparent would enjoy. Write in English.`;

/**
 * Writes memory books with the AI provider the superadmin configured.
 * `baseUrls` lets tests point the SDKs at a local fake server.
 */
class AiWriter {
  constructor(settings, { baseUrls = {} } = {}) {
    this.settings = settings;
    this.baseUrls = baseUrls;
  }

  /** The saved configuration, or the one passed in (used to test before saving). */
  config(override) {
    if (override) return override;
    const provider = this.settings.get('ai_provider');
    if (!PROVIDERS[provider]) return { provider: '' };
    return {
      provider,
      apiKey: this.settings.get(`ai_${provider}_key`),
      model: this.settings.get(`ai_${provider}_model`) || PROVIDERS[provider].defaultModel,
    };
  }

  enabled() {
    const cfg = this.config();
    return Boolean(cfg.provider && cfg.apiKey && cfg.model);
  }

  providerLabel() {
    const cfg = this.config();
    return cfg.provider ? PROVIDERS[cfg.provider].label : '';
  }

  /** A tiny request that proves the key and model work. Throws AiError with a readable message. */
  async test(cfg) {
    const text = await this.complete(cfg, {
      system: 'Reply with the single word: ready',
      content: [{ kind: 'text', text: 'Are you there?' }],
      maxTokens: 2048,
      effort: 'low',
    });
    if (!text) throw new AiError('The provider answered, but with an empty reply.');
  }

  /**
   * Write a book for the given pages.
   *   pages: [{ date, ageLabel, childName, captions: [], images: [{ data: Buffer, mime }] }]
   *   about: optional note from the parent ("Maya's first year")
   * Returns { title, subtitle, pages: [{ title, story }] } with one entry per input page.
   */
  async writeBook({ pages, about = '', childName = '' }) {
    const cfg = this.config();
    if (!cfg.provider || !cfg.apiKey) throw new AiError('AI writing is not set up yet.');

    const content = [];
    content.push({
      kind: 'text',
      text: [
        `Write a memory book with ${pages.length} page${pages.length === 1 ? '' : 's'}.`,
        childName ? `The book is about ${childName}.` : 'The book is about the whole family.',
        about ? `The parent describes it as: "${about}"` : '',
        'Give the book a title and subtitle, then a title and story for every page, in order, using the page numbers below.',
      ].filter(Boolean).join('\n'),
    });
    pages.forEach((p, i) => {
      const facts = [
        `Page ${i + 1}`,
        p.date ? `taken ${p.date}` : 'date unknown',
        p.childName && p.ageLabel ? `${p.childName} was ${p.ageLabel} old` : '',
        p.captions.length ? `the parent's captions: ${p.captions.map((c) => `"${c}"`).join(', ')}` : '',
      ].filter(Boolean).join(' · ');
      content.push({ kind: 'text', text: facts });
      for (const img of p.images) content.push({ kind: 'image', ...img });
    });

    const raw = await this.complete(cfg, { system: SYSTEM_PROMPT, content, schema: BOOK_SCHEMA, maxTokens: 16000, effort: 'medium' });
    let book;
    try {
      book = JSON.parse(raw);
    } catch {
      throw new AiError('The AI reply could not be read. Please try again.');
    }
    const byNumber = new Map((Array.isArray(book.pages) ? book.pages : []).map((p, i) => [Number(p.page) || i + 1, p]));
    const clean = (s, max) => String(s || '').replace(/\s+\n/g, '\n').trim().slice(0, max);
    return {
      title: clean(book.title, 120),
      subtitle: clean(book.subtitle, 200),
      pages: pages.map((_, i) => {
        const p = byNumber.get(i + 1) || {};
        return { title: clean(p.title, 120), story: clean(p.story, 5000) };
      }),
    };
  }

  /** Send one request to the configured provider and return the reply text. */
  async complete(cfg, { system, content, schema, maxTokens, effort }) {
    cfg = this.config(cfg);
    try {
      if (cfg.provider === 'claude') return await this.claude(cfg, { system, content, schema, maxTokens, effort });
      if (cfg.provider === 'openai') return await this.openai(cfg, { system, content, schema });
    } catch (err) {
      throw new AiError(describeError(err));
    }
    throw new AiError('Choose an AI provider first.');
  }

  async claude(cfg, { system, content, schema, maxTokens, effort }) {
    const client = new Anthropic({ apiKey: cfg.apiKey, baseURL: this.baseUrls.claude, timeout: 180000, maxRetries: 1 });
    const params = {
      model: cfg.model,
      max_tokens: maxTokens,
      system,
      messages: [{
        role: 'user',
        content: content.map((c) => (c.kind === 'image'
          ? { type: 'image', source: { type: 'base64', media_type: c.mime, data: c.data.toString('base64') } }
          : { type: 'text', text: c.text })),
      }],
      output_config: { effort, ...(schema ? { format: { type: 'json_schema', schema } } : {}) },
    };
    let response;
    if (CLAUDE_FALLBACK_MODELS.has(cfg.model)) {
      // If a request is declined, the API retries it on a suitable model inside the same call.
      response = await client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
    } else {
      response = await client.messages.create(params);
    }
    if (response.stop_reason === 'refusal') throw new AiError('The AI declined to write about these photos. Try a different selection.');
    if (response.stop_reason === 'max_tokens') throw new AiError('The AI reply was cut short. Try fewer photos.');
    return response.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  }

  async openai(cfg, { system, content, schema }) {
    const client = new OpenAI({ apiKey: cfg.apiKey, baseURL: this.baseUrls.openai, timeout: 180000, maxRetries: 1 });
    const response = await client.chat.completions.create({
      model: cfg.model,
      messages: [
        { role: 'system', content: system },
        {
          role: 'user',
          content: content.map((c) => (c.kind === 'image'
            ? { type: 'image_url', image_url: { url: `data:${c.mime};base64,${c.data.toString('base64')}` } }
            : { type: 'text', text: c.text })),
        },
      ],
      ...(schema ? { response_format: { type: 'json_schema', json_schema: { name: 'memory_book', strict: true, schema } } } : {}),
    });
    const choice = response.choices && response.choices[0];
    if (choice && choice.message && choice.message.refusal) throw new AiError('The AI declined to write about these photos. Try a different selection.');
    if (choice && choice.finish_reason === 'length') throw new AiError('The AI reply was cut short. Try fewer photos.');
    return String((choice && choice.message && choice.message.content) || '').trim();
  }
}

function describeError(err) {
  if (err instanceof AiError) return err.message;
  const is = (name) => err instanceof Anthropic[name] || err instanceof OpenAI[name];
  if (is('AuthenticationError')) return 'The API key was refused. Check that it was copied in full and is still active.';
  if (is('PermissionDeniedError')) return 'This API key is not allowed to use that model.';
  if (is('NotFoundError')) return 'That model was not found for this API key. Check the model name.';
  if (is('RateLimitError')) return 'The AI provider is busy or the account is out of credit. Try again in a minute, or check billing.';
  if (is('BadRequestError')) return `The AI provider rejected the request: ${shortMessage(err)}`;
  if (is('APIConnectionTimeoutError')) return 'The AI provider took too long to answer. Try again with fewer photos.';
  if (is('APIConnectionError')) return 'Could not reach the AI provider. Check the server’s internet connection.';
  if (is('APIError')) return `The AI provider returned an error (${err.status || 'unknown'}). Try again in a minute.`;
  console.error('AI request failed:', err);
  return 'Something went wrong while writing. Please try again.';
}

function shortMessage(err) {
  const msg = (err && err.error && err.error.error && err.error.error.message) || (err && err.message) || '';
  return msg.replace(/^\d{3}\s+/, '').slice(0, 200);
}

/**
 * Arrange photos into book pages: oldest first, photos taken within two days of
 * each other share a page (up to three), and never more than maxPages pages.
 */
function planPages(photos, maxPages = MAX_PAGES) {
  const dateOf = (p) => p.taken_on || String(p.created_at || '').slice(0, 10) || null;
  const daysBetween = (a, b) => (a && b ? Math.abs(Date.parse(b) - Date.parse(a)) / 86400000 : Infinity);
  const sorted = [...photos].sort((a, b) => String(dateOf(a)).localeCompare(String(dateOf(b))) || a.id - b.id);
  let groups = [];
  for (const p of sorted) {
    const last = groups[groups.length - 1];
    if (last && last.photos.length < 3 && daysBetween(last.date, dateOf(p)) <= 2) last.photos.push(p);
    else groups.push({ date: dateOf(p), photos: [p] });
  }
  if (groups.length > maxPages) {
    // Too many moments for one book: split the timeline into even runs instead.
    const size = Math.ceil(sorted.length / maxPages);
    groups = [];
    for (let i = 0; i < sorted.length; i += size) {
      const run = sorted.slice(i, i + size);
      groups.push({ date: dateOf(run[0]), photos: run });
    }
  }
  return groups;
}

module.exports = { AiWriter, AiError, PROVIDERS, MAX_PHOTOS, MAX_PAGES, planPages };
