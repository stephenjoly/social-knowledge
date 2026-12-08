import { createReadStream } from "node:fs";
import OpenAI from "openai";

export class Transcriber {
  constructor(
    private readonly userClient: (userId: string) => OpenAI,
    private readonly recordUsage?: (userId: string, model: string, usage: unknown, audioSeconds?: number) => void,
  ) {}

  async transcribe(
    audioPath: string,
    userId: string,
    model: string,
    audioSeconds?: number,
  ): Promise<string> {
    const client = this.userClient(userId);
    const result = await client.audio.transcriptions.create({
      file: createReadStream(audioPath),
      model,
      response_format: "json",
    }, { timeout: 180_000, maxRetries: 1 });
    this.recordUsage?.(userId, model, result.usage, audioSeconds);
    return result.text.trim();
  }
}
