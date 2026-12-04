/** Legacy resource provenance remains readable; automatic discovery is no longer run. */
import { z } from "zod";

export const videoResourceSearchResultSchema = z.object({
  status: z.enum(["found", "no_results", "unavailable", "not_applicable"]),
  message: z.string().max(1000),
  resources: z.array(z.object({
    itemId: z.string(), title: z.string().max(300), url: z.string().url().refine(value => modelPageUrl(value) === value, "Expected canonical HTTPS Printables model page"),
    match: z.literal("similar"), query: z.string().max(1000), retrievedAt: z.string(),
    sources: z.array(z.object({ url: z.string().url().refine(value => modelPageUrl(value) === value, "Expected canonical HTTPS Printables model page"), title: z.string().max(300) })).max(20),
  }).strict().refine(resource => resource.sources.some(source => source.url === resource.url), "Recommended URL must appear in returned sources")).max(9),
}).strict();
export type VideoResourceSearchResult = z.infer<typeof videoResourceSearchResultSchema>;
export function modelPageUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || !["printables.com", "www.printables.com"].includes(url.hostname)) return null;
    if (!/^\/(?:[a-z]{2}\/)?model\/\d+(?:-[a-zA-Z0-9_-]+)?\/?$/.test(url.pathname)) return null;
    url.hash = ""; url.search = "";
    return url.href;
  } catch { return null; }
}
