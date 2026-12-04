import Fastify from "fastify";
import staticFiles from "@fastify/static";
import { fileURLToPath } from "node:url";

// Standalone synthetic design review; no application, database or AI services.
const port = Number(process.env.PASEO_PORT ?? 4186);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error("Invalid design preview port");
const app = Fastify();
await app.register(staticFiles, {
  root: fileURLToPath(new URL("../designs/app/video-reprocess/", import.meta.url)),
  index: "index.html",
  dotfiles: "deny",
});
await app.listen({ host: "127.0.0.1", port });
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => void app.close());
