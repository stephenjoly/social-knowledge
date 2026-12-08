import type OpenAI from "openai";
import { Stream } from "openai/streaming";
import { z } from "zod";

type Provider = "openai" | "cerebras";

// A rate in USD per million tokens is 1,000 nano-USD per token.
// Standard list rates, verified 2026-12-07. Model-specific rates and long-prompt
// adjustments come from https://developers.openai.com/api/docs/pricing.
const openAiRates = new Map([
  ["gpt-6-luna", { input: 0.10, cached: 0.01, output: 0.50 }],
  ["gpt-6.1-sol", { input: 2, cached: 0.10, output: 10 }],
  ["gpt-6-astra", { input: 10, cached: 1, output: 50 }],
]);

const transcriptionRates = new Map<string, { minute: number; input?: number; output?: number }>([
  ["gpt-4o-mini-transcribe", { input: 1.25, output: 5, minute: 0.003 }],
  ["gpt-4o-transcribe", { input: 2.50, output: 10, minute: 0.006 }],
  ["gpt-4o-transcribe-diarize", { input: 2.50, output: 10, minute: 0.006 }],
  ["whisper-1", { minute: 0.006 }],
]);

const tokenCount = z.number().int().nonnegative().max(10_000_000);
const tokenDetails = z.object({
  cached_tokens: tokenCount.optional(),
  audio_tokens: tokenCount.optional(),
});
const responseUsage = z.object({
  input_tokens: tokenCount,
  output_tokens: tokenCount,
  input_tokens_details: tokenDetails.nullish(),
});
const chatUsage = z.object({
  prompt_tokens: tokenCount,
  completion_tokens: tokenCount,
  prompt_tokens_details: tokenDetails.nullish(),
  completion_tokens_details: tokenDetails.nullish(),
});
const transcriptionTokens = responseUsage.extend({ type: z.literal("tokens") });
const seconds = z.number().finite().positive().max(86_400);
const transcriptionDuration = z.object({ type: z.literal("duration"), seconds });

function nanoDollars(amount: number) {
  return Math.round(amount * 1_000);
}

export function generationEstimate(
  provider: Provider,
  model: string,
  usage: unknown,
) {
  const response = responseUsage.safeParse(usage);
  const chat = chatUsage.safeParse(usage);
  if (!response.success && !chat.success) return null;
  const input = response.success ? response.data.input_tokens : chat.data!.prompt_tokens;
  const output = response.success ? response.data.output_tokens : chat.data!.completion_tokens;
  const detail = response.success ? response.data.input_tokens_details : chat.data!.prompt_tokens_details;
  const cached = detail?.cached_tokens ?? 0;
  if (cached > input) return null;

  if (provider === "cerebras") {
    // https://inference-docs.cerebras.ai/models/qwen-3.8-27b.md
    // Cached input is billed at the same rate.
    return model === "qwen-3.8-27b" ? nanoDollars(input * 0.99 + output * 1.49) : null;
  }
  if (model === "gpt-audio-1.5") {
    // https://developers.openai.com/api/docs/models/gpt-audio-1.5
    const audioInput = detail?.audio_tokens;
    const audioOutput = chat.data?.completion_tokens_details?.audio_tokens ?? 0;
    if (audioInput === undefined || audioInput > input || audioOutput > output) return null;
    return nanoDollars(
      (input - audioInput) * 2.50 + audioInput * 32 +
      (output - audioOutput) * 10 + audioOutput * 64,
    );
  }
  const rate = openAiRates.get(model);
  if (!rate) return null;
  const long = input > 272_000;
  return nanoDollars(
    ((input - cached) * rate.input + cached * rate.cached) * (long ? 2 : 1) +
    output * rate.output * (long ? 1.5 : 1),
  );
}

export function transcriptionMeasurement(model: string, usage: unknown, audioSeconds?: number) {
  const measured = transcriptionDuration.safeParse(usage);
  const fallback = seconds.safeParse(audioSeconds);
  const quantity = measured.data?.seconds ?? fallback.data ?? null;
  const rate = transcriptionRates.get(model);
  const tokens = transcriptionTokens.safeParse(usage);
  const costNanoUsd = rate && tokens.success && rate.input !== undefined && rate.output !== undefined
    ? nanoDollars(tokens.data.input_tokens * rate.input + tokens.data.output_tokens * rate.output)
    : rate && quantity !== null
      ? Math.round(quantity / 60 * rate.minute * 1_000_000_000)
      : null;
  return { quantity, costNanoUsd };
}

function observeStream<T>(
  client: OpenAI,
  stream: Stream<T>,
  usageFrom: (event: T) => unknown,
  record: (usage: unknown) => void,
) {
  let recorded = false;
  return new Stream(async function* () {
    let usage: unknown;
    try {
      for await (const event of stream) {
        usage = usageFrom(event) ?? usage;
        yield event;
      }
    } finally {
      if (!recorded) {
        recorded = true;
        record(usage);
      }
    }
  }, stream.controller, client);
}

/** Meter successful response bodies using the SDK's parser, without buffering streams. */
export function meterGenerationClient(
  client: OpenAI,
  provider: Provider,
  record: (model: string, costNanoUsd: number | null) => void,
) {
  const responses = client.responses.create.bind(client.responses);
  client.responses.create = ((
    input: Parameters<typeof responses>[0],
    options?: Parameters<typeof responses>[1],
  ) => {
    const model = input.model ?? "";
    const report = (usage: unknown) => record(model, generationEstimate(provider, model, usage));
    return responses(input, options)._thenUnwrap(result => {
      if (result instanceof Stream)
        return observeStream(client, result, event =>
          event.type === "response.completed" || event.type === "response.incomplete" || event.type === "response.failed"
            ? event.response.usage
            : undefined, report);
      report(result?.usage);
      return result;
    });
  }) as typeof client.responses.create;

  const completions = client.chat.completions.create.bind(client.chat.completions);
  client.chat.completions.create = ((
    input: Parameters<typeof completions>[0],
    options?: Parameters<typeof completions>[1],
  ) => {
    const report = (usage: unknown) => record(input.model, generationEstimate(provider, input.model, usage));
    return completions(input, options)._thenUnwrap(result => {
      if (result instanceof Stream)
        return observeStream(client, result, chunk => chunk.usage, report);
      report(result?.usage);
      return result;
    });
  }) as typeof client.chat.completions.create;
  return client;
}
