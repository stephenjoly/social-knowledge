import { buildReprocessReview } from "./reprocess-review.js";

const review = await buildReprocessReview();
// This entrypoint is only a loopback synthetic test server, never production.
globalThis.fetch = (async () => {
  throw new Error("Synthetic review blocks external requests");
}) as typeof fetch;
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => void review.close());
await review.app.listen({ host: "127.0.0.1", port: 4187 });
review.worker.start();
console.log("Synthetic reprocess review listening on http://127.0.0.1:4187");
