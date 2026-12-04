import type { ReanalysisScope } from "./reanalysis.js";
import { Reanalysis } from "./reanalysis.js";

export type ReprocessCommand = ReanalysisScope & {
  mode: "dry-run" | "apply" | "rollback";
};
export type ReprocessRuntimeFactory = (command: ReprocessCommand) => Promise<{
  reanalysis: Reanalysis;
  close(): void | Promise<void>;
}>;

export const reprocessUsage =
  "reprocess --owner <id> --capture <id> (--dry-run <manifest> | --apply <manifest> | --rollback <manifest>)";

export function parseReprocessArgs(args: string[]): ReprocessCommand {
  if (args.length !== 6) throw new Error(reprocessUsage);
  const options = new Map<string, string>();
  const allowed = [
    "--owner",
    "--capture",
    "--dry-run",
    "--apply",
    "--rollback",
  ];
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index]!;
    const value = args[index + 1];
    if (
      !allowed.includes(flag) ||
      options.has(flag) ||
      !value ||
      value.startsWith("--")
    )
      throw new Error(reprocessUsage);
    options.set(flag, value);
  }
  const ownerUserId = options.get("--owner");
  const captureId = options.get("--capture");
  const modes = (["dry-run", "apply", "rollback"] as const).filter((mode) =>
    options.has(`--${mode}`),
  );
  if (
    !ownerUserId ||
    !captureId ||
    modes.length !== 1 ||
    !/^[a-zA-Z0-9_-]{1,200}$/.test(ownerUserId) ||
    !/^[a-zA-Z0-9_-]{1,200}$/.test(captureId)
  )
    throw new Error(reprocessUsage);
  const mode = modes[0]!;
  return {
    ownerUserId,
    captureId,
    mode,
    manifestPath: options.get(`--${mode}`)!,
  };
}

/** Composition is injected so CLI dry-runs share ingestion's owner-scoped
 * video analyzer. Apply/rollback need no AI credentials and call no models.
 */
export async function runReprocessCli(
  args: string[],
  factory: ReprocessRuntimeFactory,
): Promise<{
  status: "planned" | "applied" | "rolled-back";
  planHash?: string;
}> {
  const command = parseReprocessArgs(args);
  const runtime = await factory(command);
  try {
    if (command.mode === "dry-run")
      return await runtime.reanalysis.dryRun(command);
    if (command.mode === "apply")
      return await runtime.reanalysis.apply(command);
    return await runtime.reanalysis.rollback(command);
  } finally {
    await runtime.close();
  }
}
