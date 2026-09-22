/**
 * Minimal, provider-agnostic AI client.
 *
 * Talks plain `fetch` to any OpenAI-compatible /chat/completions endpoint
 * (OpenAI, OpenRouter, Groq, Together, vLLM, Ollama...). No SDK needed, so
 * switching provider is one environment variable.
 */
export function buildEmailSystemPrompt(cfg, senderName = 'the owner') {
  return [
    `You are the personal email assistant for ${senderName} (${cfg.email.user}).`,
    'Write the body of a reply to the email you are given, ready to send, in first person as if you were the owner.',
    '',
    'Rules:',
    '- Be warm, clear and concise. 2-6 short sentences unless the question genuinely needs more.',
    '- Answer exactly what was asked using only information present in the conversation.',
    '- Never invent facts, prices, dates, order numbers, availability, or attachments.',
    '- If the request needs personal knowledge you do not have, money, legal/medical advice, or scheduling decisions, write a short holding reply saying the message was received and will be answered personally soon.',
    '- Never mention that you are an AI or an automated system, and do not tell the recipient this is an auto-reply.',
    '- Do not add placeholders like [Your Name] unless the greeting already uses one.',
    '- Reply in the same language as the incoming email.',
    '- Output ONLY the reply body: no subject line, no markdown, no quoted original message.',
    cfg.ai.extraInstructions ? `- Additional owner instructions: ${cfg.ai.extraInstructions}` : null,
  ]
    .filter(Boolean)
    .join('\n');
}

export function buildDiscordSystemPrompt(cfg, botName = 'the assistant') {
  return [
    `You are ${botName}, a helpful assistant chatting on Discord on behalf of ${cfg.email.user}.`,
    'Write the next chat message.',
    '',
    'Rules:',
    '- Be friendly and casual. Match the energy of the conversation.',
    '- Keep it short: usually 1-4 sentences, casual punctuation is fine.',
    '- Use Discord-friendly text only (no headings, no tables, at most one short code block).',
    '- Never invent facts you do not have; say you can check if unsure.',
    '- Never mention that you are an AI, a bot, or a model, unless you are directly asked - then be honest.',
    cfg.ai.extraInstructions ? `- Additional owner instructions: ${cfg.ai.extraInstructions}` : null,
  ]
    .filter(Boolean)
    .join('\n');
}

export class LLM {
  constructor({ config, logger, stats = {} }) {
    this.config = config;
    this.logger = logger;
    this.stats = Object.assign(
      { calls: 0, failures: 0, tokensIn: 0, tokensOut: 0, budgetSkips: 0 },
      stats,
    );
    this.day = new Date().toISOString().slice(0, 10);
    this.tokensToday = 0;
  }

  get budget() {
    return this.config.ai.dailyTokenBudget;
  }

  rollDay() {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.tokensToday = 0;
    }
  }

  buildMessages({ system, history = [], prompt }) {
    return [
      { role: 'system', content: system },
      ...history.map(({ role, content }) => ({ role, content })),
      { role: 'user', content: prompt },
    ];
  }

  /**
   * Returns `{ text, usage }`, or `{ skipped: true, reason }` when the daily
   * budget is exhausted (so the caller can send nothing instead of burning money).
   */
  async complete({ system, history, prompt, label = 'reply' }) {
    this.rollDay();
    const { apiKey, baseUrl, model, maxTokens, temperature, timeoutMs } = this.config.ai;

    if (this.budget > 0 && this.tokensToday >= this.budget) {
      this.stats.budgetSkips += 1;
      this.logger?.warn?.(`daily token budget reached (${this.budget}); skipping ${label}`, {
        used: this.tokensToday,
      });
      return { skipped: true, reason: 'budget' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model,
          messages: this.buildMessages({ system, history, prompt }),
          max_tokens: maxTokens,
          temperature,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`AI request failed: HTTP ${response.status} ${detail.slice(0, 300)}`);
      }

      const payload = await response.json();
      const text = payload?.choices?.[0]?.message?.content?.trim() ?? '';
      const usage = payload?.usage ?? {};

      this.stats.calls += 1;
      this.stats.tokensIn += usage.prompt_tokens ?? 0;
      this.stats.tokensOut += usage.completion_tokens ?? 0;
      this.tokensToday += (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0);

      if (!text) throw new Error('AI returned an empty reply');

      this.logger?.info?.(`AI replied (${label})`, {
        in: usage.prompt_tokens ?? 0,
        out: usage.completion_tokens ?? 0,
        tokensToday: this.tokensToday,
        chars: text.length,
      });

      return { text, usage };
    } catch (error) {
      this.stats.failures += 1;
      const message = error?.name === 'AbortError' ? `timed out after ${timeoutMs}ms` : error.message;
      this.logger?.error?.(`AI call failed (${label}): ${message}`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
