import type { Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { SupabaseClient } from '@supabase/supabase-js';
import { tmpdir } from 'node:os';

import type { Server } from './codex.ts';
import { cleanName } from './entries.ts';

const retrySeconds = 5; // while the server cannot be reached
const readSeconds = 30; // for one whole reading, starting the program included
const limitsMax = 10;

/** One plan limit: its window, the model it is for (null: all), the percent used and when it resets. */
export type Limit = { minutes: number | null; model: string | null; used: number; resets: string | null };
type Found = Limit | null;

const usageCall = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET';
export type AskClaude = (input: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Pick<Query, typeof usageCall>;

const number = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** Null without a percentage. Built field by field, so nothing else in the answer can come along. */
function limit(minutes: unknown, model: string | null, used: unknown, resets: unknown): Found {
  if (!number(used)) return null;
  const at = typeof resets === 'string' || number(resets) ? new Date(resets) : null;
  return {
    minutes: number(minutes) && minutes > 0 ? Math.round(minutes) : null,
    model,
    used: Math.min(100, Math.max(0, Math.round(used))),
    resets: at && !Number.isNaN(at.getTime()) ? at.toISOString() : null,
  };
}

/** One reading. Null when it fails, finds nothing, takes too long or the Mac is `gone`; `over` closes the program in every case. */
async function reading(gone: AbortSignal, read: (over: AbortController) => Promise<Found[]>): Promise<Limit[] | null> {
  if (gone.aborted) return null;
  const over = new AbortController();
  const end = () => over.abort();
  const ended = new Promise<Found[]>((resolve) => over.signal.addEventListener('abort', () => resolve([])));
  const timer = setTimeout(end, readSeconds * 1000);
  gone.addEventListener('abort', end);
  try {
    const limits = (await Promise.race([read(over), ended])).filter((found) => found !== null).slice(0, limitsMax);
    return limits.length ? limits : null;
  } catch {
    return null; // never shown: the error can hold account data
  } finally {
    clearTimeout(timer);
    gone.removeEventListener('abort', end);
    end();
  }
}

/** Says nothing, so no message is sent to the model. */
async function* silence(signal: AbortSignal): AsyncGenerator<never> {
  if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve));
}

export function readClaude(claude: AskClaude, env: Options['env'], gone: AbortSignal) {
  return reading(gone, async (over) => {
    const options: Options = { settingSources: [], strictMcpConfig: true, persistSession: false, cwd: tmpdir(), env, abortController: over };
    const { rate_limits: limits } = await claude({ prompt: silence(over.signal), options })[usageCall]({ skipBehaviors: true });
    const week = 7 * 24 * 60;
    return [
      limit(5 * 60, null, limits?.five_hour?.utilization, limits?.five_hour?.resets_at),
      limit(week, null, limits?.seven_day?.utilization, limits?.seven_day?.resets_at),
      limit(week, 'Opus', limits?.seven_day_opus?.utilization, limits?.seven_day_opus?.resets_at),
      limit(week, 'Sonnet', limits?.seven_day_sonnet?.utilization, limits?.seven_day_sonnet?.resets_at),
      ...(limits?.model_scoped ?? []).map((scoped) => {
        const model = cleanName(scoped.display_name);
        return model ? limit(week, model, scoped.utilization, scoped.resets_at) : null; // without a name it would pass for all models
      }),
    ];
  });
}

export function readCodex(start: () => Server, gone: AbortSignal) {
  return reading(gone, async (over) => {
    const server = start();
    over.signal.addEventListener('abort', server.close);
    server.send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'runvia', title: 'Runvia', version: '1.0.0' }, capabilities: null } });
    for await (const line of server.lines) {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message?.method || (message?.id !== 1 && message?.id !== 2)) continue; // Codex numbers its own requests too
      if (message.error) return [];
      if (message.id === 1) {
        server.send({ method: 'initialized' });
        server.send({ id: 2, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } });
      } else {
        const { primary, secondary } = message.result.rateLimits;
        return [primary, secondary].map((found) =>
          limit(found?.windowDurationMins, null, found?.usedPercent, number(found?.resetsAt) ? found.resetsAt * 1000 : null));
      }
    }
    return [];
  });
}

/** Sends how much of the plan limits is used, again and again. Returns once the Mac has been disconnected. */
export async function sendUsage(client: SupabaseClient, tools: { claude: AskClaude; codex: () => Server; env: Options['env'] }, wait: (seconds: number) => Promise<unknown>, gone: AbortSignal) {
  const over = new Promise((resolve) => gone.addEventListener('abort', resolve));
  while (!gone.aborted) {
    const asked = await client.rpc('publish_usage', { usage: null }); // first, so nothing is read while offline
    if (!asked.error && asked.data === null) return;
    let seconds = retrySeconds;
    if (!asked.error) {
      const [claude, codex] = await Promise.all([readClaude(tools.claude, tools.env, gone), readCodex(tools.codex, gone)]);
      if (gone.aborted) return;
      const sent = await client.rpc('publish_usage', { usage: { claude, codex } });
      if (!sent.error && sent.data === null) return;
      seconds = sent.error ? asked.data : sent.data;
    }
    await Promise.race([wait(seconds), over]);
  }
}
