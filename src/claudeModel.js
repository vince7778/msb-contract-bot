/**
 * One place for the Claude model the bot uses.
 *
 * claude-sonnet-4-5-20250929 was retired on 2026-11-30 and every request
 * started failing with a 404 (Zach / Abejorro Transportation, 2026-12-01).
 * The model ID used to be hard-coded in eight files; now it lives here, and
 * can be overridden with the CLAUDE_MODEL env var on Railway without a code
 * change.
 *
 * Claude Sonnet 5.5 thinks by default. These calls are short single-shot
 * generations (emails, one-pagers, JSON parsing) with small max_tokens, and
 * the retired model never thought before answering, so thinking is turned
 * off with { type: 'between_tools' } (the lowest setting on Sonnet 5.5).
 * That field is rejected by every other model, so it's only sent for 5.5.
 */

const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';

/** Spread into messages.create(): `{ ...claudeParams(), max_tokens, messages }` */
function claudeParams() {
  const params = { model: CLAUDE_MODEL };
  if (CLAUDE_MODEL === 'claude-sonnet-5-5') {
    params.thinking = { type: 'between_tools' };
  }
  return params;
}

/** Text of the first text block (reads by block type, not position). */
function textOf(response) {
  const block = (response && response.content || []).find(b => b && b.type === 'text');
  return block ? block.text : '';
}

module.exports = { CLAUDE_MODEL, claudeParams, textOf };
