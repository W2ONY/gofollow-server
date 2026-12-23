import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { makeCertificates } from "./test/certificates.ts";

export default defineConfig(async () => {
  const certificates = makeCertificates();
  return {
    plugins: [cloudflareTest({
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.template.jsonc" },
      miniflare: { bindings: { ...certificates, APNS_KEY: certificates.TEST_LEAF_KEY, APNS_KEY_ID: "TESTKEY123", MIGRATIONS: await readD1Migrations("./migrations") } },
    })],
    test: { include: ["test/**/*.test.ts"] },
  };
});
