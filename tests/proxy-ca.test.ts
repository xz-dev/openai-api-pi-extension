import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { rootCertificates } from "node:tls";
import { loadProxyConfig, parsePluginMetadataConfig } from "../src/plugin-config.ts";

const proxy = "proxy: https://proxy.example:4433\n";
const cert = new X509Certificate(rootCertificates[0]);

test("file and inline CA settings load the same certificate without changing metadata", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "proxy-ca-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "ca.pem"), cert.toString());
  for (const setting of ["proxy_ca_file: ca.pem", `proxy_ca_base64: ${cert.raw.toString("base64")}`,
    `proxy_ca_base64: ${Buffer.from(cert.toString()).toString("base64")}`]) {
    assert.deepEqual(await loadProxyConfig(proxy + setting, dir), {
      fixedProxy: "https://proxy.example:4433/", proxyCa: cert.toString(),
    });
    assert.deepEqual(parsePluginMetadataConfig(proxy + setting), parsePluginMetadataConfig(proxy));
  }
});

test("invalid proxy CA settings fail closed without echoing input", async () => {
  for (const text of ["proxy_ca_file: secret", "proxy: http://localhost\nproxy_ca_file: secret",
    proxy + "proxy_ca_file: secret\nproxy_ca_base64: secret", proxy + "proxy_ca_file: missing-secret.pem",
    proxy + "proxy_ca_base64: false", proxy + "proxy_ca_base64: c2VjcmV0",
    proxy + `proxy_ca_base64: ${cert.raw.toString("base64")}!`]) {
    await assert.rejects(loadProxyConfig(text, "."), (error: Error) => {
      assert.match(error.message, /proxy_ca_/);
      assert.doesNotMatch(error.message, /secret|c2VjcmV0/);
      return true;
    });
  }
});
