import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(content = '{"namespace":"preview-pr86"}') {
  const root = mkdtempSync(path.join(os.tmpdir(), "preview-storage-")); roots.push(root);
  mkdirSync(path.join(root, "preview-storage"));
  writeFileSync(path.join(root, "preview-storage", "preview-pr86.example.test.json"), content);
  return { DATA_DIR: root, VAULT_DIR: path.join(root, "vault"), MEDIA_DIR: path.join(root, "media"), API_TOKEN: "synthetic-token-for-config-tests" };
}
it("isolates only the explicitly configured preview host across all three roots", () => {
  const env = fixture();
  const isolated = loadConfig({ ...env, DOKPLOY_DEPLOY_URL: "preview-pr86.example.test" });
  expect(isolated.databasePath).toBe(path.join(env.DATA_DIR, "preview-pr86", "social-knowledge.sqlite3"));
  expect(isolated.vaultDir).toBe(path.join(env.VAULT_DIR, "preview-pr86"));
  expect(isolated.mediaDir).toBe(path.join(env.MEDIA_DIR, "preview-pr86"));
  for (const host of [undefined, "production.example.test", "preview-other.example.test", "../preview-pr86.example.test"]) {
    expect(loadConfig({ ...env, DOKPLOY_DEPLOY_URL: host }).dataDir).toBe(env.DATA_DIR);
  }
});
it("fails closed on malformed or escaping configured namespaces", () => {
  for (const value of ['{"namespace":"../shared"}', '{"namespace":"preview-pr86","other":true}', 'not-json', 'x'.repeat(2049)]) {
    expect(() => loadConfig({ ...fixture(value), DOKPLOY_DEPLOY_URL: "preview-pr86.example.test" })).toThrow("Invalid preview storage configuration");
  }
});
