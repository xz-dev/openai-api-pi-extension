import { validateFixedProxyUrl } from "@xz-dev/ai-transport";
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

/** Reads the routing key without validating model rules or exposing the URL to metadata. */
export function parseFixedProxyConfig(text: string | undefined): string | undefined {
  return readFixedProxy(parseConfigYaml(text));
}

export function parsePluginMetadataConfig(text: string | undefined, options: MetadataConfigOptions = {}) {
  const root = parseConfigYaml(text, options.pathPrefix);
  readFixedProxy(root, options.pathPrefix ? `${options.pathPrefix}.proxy` : undefined);
  return parseMetadataConfigValue(root, options);
}
