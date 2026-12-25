import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { validateFixedProxyUrl } from "pi-extension-utils/transport";
import { parseConfigYaml, parseMetadataConfigValue, type MetadataConfigOptions } from "./metadata-config.ts";
import { MetadataConfigError } from "./model-metadata.ts";

function readFixedProxy(root: Record<string, unknown>, path = "proxy"): string | undefined {
  if (!Object.hasOwn(root, "proxy")) return undefined;
  const value = root.proxy;
  try {
    // Don't let WHATWG normalization silently repair an invalid YAML endpoint.
    if (typeof value === "string" && !/[\s\\\x00-\x1f\x7f]/.test(value)) {
      const authority = /^[^:]+:\/\/([^/?#]*)/.exec(value)?.[1];
      if (!authority?.endsWith(":")) return validateFixedProxyUrl(value);
    }
  } catch {
    // Keep validator details out of configuration diagnostics.
  }
  throw new MetadataConfigError(path, "expected a fixed HTTP(S) or SOCKS proxy URL with a valid host and port");
}

function proxyConfig(root: Record<string, unknown>, prefix = "") {
  const fixedProxy = readFixedProxy(root, `${prefix}proxy`);
  const file = root.proxy_ca_file;
  const inline = root.proxy_ca_base64;
  if (file !== undefined && inline !== undefined) {
    throw new MetadataConfigError(`${prefix}proxy_ca_file`, "choose either proxy_ca_file or proxy_ca_base64");
  }
  const key = file !== undefined ? "proxy_ca_file" : "proxy_ca_base64";
  const value = root[key];
  if (value === undefined) return { fixedProxy };
  if (!fixedProxy?.startsWith("https://") || typeof value !== "string" || !value.trim()) {
    throw new MetadataConfigError(prefix + key, "expected a non-empty string and a fixed HTTPS proxy");
  }
  return { fixedProxy, key, value };
}

export async function loadProxyConfig(text: string | undefined, directory: string) {
  const { fixedProxy, key, value } = proxyConfig(parseConfigYaml(text));
  if (!key || !value) return { fixedProxy };
  try {
    const data = key === "proxy_ca_file" ? await readFile(resolve(directory, value)) : Buffer.from(value, "base64");
    if (key === "proxy_ca_base64" && data.toString("base64") !== value.replace(/\s/g, "")) throw new Error();
    const cert = new X509Certificate(data);
    // Reject trailing keys, bundles and partially parsed DER rather than silently trusting the first block.
    if (!cert.ca || (!cert.raw.equals(data) && cert.toString().replace(/\s/g, "") !== data.toString().replace(/\s/g, ""))) {
      throw new Error();
    }
    return { fixedProxy, proxyCa: cert.toString() };
  } catch {
    throw new MetadataConfigError(key, "expected one readable CA certificate (PEM or DER)");
  }
}

/** Reads the routing key without validating model rules or exposing the URL to metadata. */
export function parseFixedProxyConfig(text: string | undefined): string | undefined {
  return proxyConfig(parseConfigYaml(text)).fixedProxy;
}

export function parsePluginMetadataConfig(text: string | undefined, options: MetadataConfigOptions = {}) {
  const root = parseConfigYaml(text, options.pathPrefix);
  proxyConfig(root, options.pathPrefix ? `${options.pathPrefix}.` : "");
  return parseMetadataConfigValue(root, options);
}
