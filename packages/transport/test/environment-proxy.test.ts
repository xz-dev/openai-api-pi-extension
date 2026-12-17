import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createEnvironmentProxyFetch, resolveEnvironmentProxy } from "../src/environment-proxy.js";
import { listen, loopbackTls, startHttpProxy, startSocks5Proxy } from "./fixtures/loopback-proxy.js";

const proxyKeys = ["http_proxy", "https_proxy", "ws_proxy", "wss_proxy", "all_proxy", "no_proxy",
	"npm_config_http_proxy", "npm_config_https_proxy", "npm_config_proxy", "npm_config_no_proxy", "npm_config_noproxy"];
const close: Array<() => Promise<void>> = [];
const systemCa = getCACertificates("default");
const httpOrigin = () => track(listen(createServer((_request, response) => response.end("origin"))));
const httpsOrigin = () => track(listen(createHttpsServer(loopbackTls, (_request, response) => response.end("secure origin")), "https"));

async function track<T extends { close(): Promise<void> }>(start: Promise<T>) {
	const server = await start;
	close.push(server.close);
	return server;
}

beforeEach(() => {
	for (const key of proxyKeys) {
		vi.stubEnv(key, undefined);
		vi.stubEnv(key.toUpperCase(), undefined);
	}
});

afterEach(async () => {
	await Promise.all(close.splice(0).map((stop) => stop()));
	setDefaultCACertificates(systemCa);
	vi.unstubAllEnvs();
});

it("keeps Pi NO_PROXY domain, wildcard, IPv6 and port matching", () => {
	const env = { HTTPS_PROXY: "http://proxy.invalid:8080", NO_PROXY: "example.com, .wildcard.org, *.star.net, [0:0:0:0:0:0:0:1], [2001:db8::1], 127.0.0.1:8080, [2001:0db8:0:0:0:0:0:2]:443" };
	for (const host of ["example.com", "api.example.com", "wildcard.org", "api.wildcard.org", "star.net", "api.star.net", "[::1]:80", "[2001:db8::1]", "127.0.0.1:8080", "[2001:db8::2]"]) {
		expect(resolveEnvironmentProxy(`https://${host}`, env), host).toBeUndefined();
	}
	for (const host of ["notexample.com", "127.0.0.1:3000", "[2001:db8::2]:8443"]) {
		expect(resolveEnvironmentProxy(`https://${host}`, env), host).toBe(env.HTTPS_PROXY);
	}
	expect(resolveEnvironmentProxy("https://other.test", { ...env, NO_PROXY: " * " })).toBeUndefined();
});

it("resolves lowercase, uppercase, npm and scoped aliases with protocol fallbacks", () => {
	vi.stubEnv("https_proxy", "http://process.invalid");
	expect(resolveEnvironmentProxy("wss://origin.test", { HTTPS_PROXY: "http://scoped.invalid" })).toBe("http://scoped.invalid");
	expect(resolveEnvironmentProxy("wss://origin.test", { WSS_PROXY: "http://websocket.invalid" })).toBe("http://websocket.invalid");
	expect(resolveEnvironmentProxy("ws://origin.test", { WS_PROXY: "socks4://proxy.invalid" })).toBe("socks4://proxy.invalid");
	expect(resolveEnvironmentProxy("ws://origin.test", { ws_proxy: "socks4a://proxy.invalid" })).toBe("socks4a://proxy.invalid");
	expect(resolveEnvironmentProxy("wss://origin.test", { wss_proxy: "socks5://proxy.invalid" })).toBe("socks5://proxy.invalid");
	expect(resolveEnvironmentProxy("http://origin.test", { ALL_PROXY: "socks5h://proxy.invalid" })).toBe("socks5h://proxy.invalid");
	expect(resolveEnvironmentProxy("http://origin.test", { HTTP_PROXY: "proxy.invalid:8080" })).toBe("http://proxy.invalid:8080");
	expect(resolveEnvironmentProxy("https://origin.test", { npm_config_https_proxy: "proxy.invalid:8443" })).toBe("https://proxy.invalid:8443");
	expect(resolveEnvironmentProxy("http://origin.test", { HTTP_PROXY: "proxy.invalid:8080", npm_config_no_proxy: "origin.test" })).toBeUndefined();
});

it("uses HTTP proxy settings before generic proxies for secure destinations", () => {
	const env = { HTTP_PROXY: "proxy.invalid:8080", ALL_PROXY: "socks5h://generic.invalid" };
	for (const protocol of ["https", "wss"]) {
		const target = `${protocol}://origin.test`;
		expect(resolveEnvironmentProxy(target, env)).toBe("http://proxy.invalid:8080");
		expect(resolveEnvironmentProxy(target, { ...env, npm_config_http_proxy: "https://npm.invalid" })).toBe("https://npm.invalid");
		expect(resolveEnvironmentProxy(target, { ...env, HTTPS_PROXY: "https://secure.invalid" })).toBe("https://secure.invalid");
	}
});

it.each(["HTTP_PROXY", "http_proxy", "npm_config_http_proxy", "NPM_CONFIG_HTTP_PROXY", "npm_config_proxy", "NPM_CONFIG_PROXY", "ALL_PROXY", "all_proxy"])("forwards absolute-form HTTP using process %s", async (key) => {
	const [origin, proxy] = await Promise.all([httpOrigin(), track(startHttpProxy())]);
	vi.stubEnv(key, proxy.url);
	const fetch = createEnvironmentProxyFetch();
	expect(await (await fetch(`${origin.url}/path`)).text()).toBe("origin");
	expect(proxy.forwarded).toEqual([{ url: `${origin.url}/path`, authorization: undefined }]);
	expect(proxy.tunnels).toEqual([]);
});

it.each(["NO_PROXY", "no_proxy", "npm_config_no_proxy", "NPM_CONFIG_NO_PROXY", "npm_config_noproxy", "NPM_CONFIG_NOPROXY"])("bypasses a local proxy using %s", async (key) => {
	const [origin, proxy] = await Promise.all([httpOrigin(), track(startHttpProxy())]);
	const fetch = createEnvironmentProxyFetch(globalThis.fetch, { HTTP_PROXY: proxy.url, [key]: new URL(origin.url).host });
	expect(await (await fetch(origin.url)).text()).toBe("origin");
	expect(proxy.forwarded).toEqual([]);
});

it.each([false, true])("CONNECT tunnels HTTPS through HTTP(S) proxy (TLS proxy: %s)", async (secureProxy) => {
	setDefaultCACertificates([loopbackTls.cert, ...systemCa]);
	const [origin, proxy] = await Promise.all([httpsOrigin(), track(startHttpProxy(secureProxy))]);
	const fetch = createEnvironmentProxyFetch(globalThis.fetch, { NPM_CONFIG_HTTPS_PROXY: proxy.url });
	expect(await (await fetch(origin.url)).text()).toBe("secure origin");
	expect(proxy.tunnels).toEqual([new URL(origin.url).host]);
	expect(proxy.forwarded).toEqual([]);
});

it("forwards HTTP over HTTPS without CONNECT and applies proxy URL credentials", async () => {
	setDefaultCACertificates([loopbackTls.cert, ...systemCa]);
	const [origin, proxy] = await Promise.all([httpOrigin(), track(startHttpProxy(true))]);
	const proxyUrl = new URL(proxy.url);
	proxyUrl.username = "proxy user";
	proxyUrl.password = "s+cret";
	const fetch = createEnvironmentProxyFetch(globalThis.fetch, { HTTP_PROXY: proxyUrl.href });
	expect(await (await fetch(`${origin.url}//same-origin`)).text()).toBe("origin");
	expect(proxy.forwarded).toEqual([{ url: `${origin.url}//same-origin`, authorization: `Basic ${Buffer.from("proxy user:s+cret").toString("base64")}` }]);
	expect(proxy.tunnels).toEqual([]);
});

it("re-evaluates NO_PROXY on redirects instead of proxying the second hop", async () => {
	const [direct, proxy] = await Promise.all([httpOrigin(), track(startHttpProxy())]);
	const redirect = await track(listen(createServer((_request, response) => response.writeHead(302, { location: direct.url }).end())));
	const fetch = createEnvironmentProxyFetch(globalThis.fetch, { HTTP_PROXY: proxy.url, NO_PROXY: new URL(direct.url).host });
	expect(await (await fetch(redirect.url)).text()).toBe("origin");
	expect(proxy.forwarded).toEqual([{ url: `${redirect.url}/`, authorization: undefined }]);
});

it("SOCKS5 forwards HTTP and SOCKS5h forwards the unresolved hostname", async () => {
	const [origin, proxy] = await Promise.all([httpOrigin(), track(startSocks5Proxy())]);
	const fetchLocalDns = createEnvironmentProxyFetch(globalThis.fetch, { HTTP_PROXY: proxy.url });
	expect(await (await fetchLocalDns(origin.url)).text()).toBe("origin");
	const fetchProxyDns = createEnvironmentProxyFetch(globalThis.fetch, { HTTP_PROXY: proxy.url.replace("socks5:", "socks5h:") });
	expect(await (await fetchProxyDns(origin.url.replace("127.0.0.1", "proxy-only.invalid"))).text()).toBe("origin");
	const port = Number(new URL(origin.url).port);
	expect(proxy.destinations).toEqual([{ host: "127.0.0.1", port }, { host: "proxy-only.invalid", port }]);
});

it("SOCKS5 tunnels TLS to the target", async () => {
	setDefaultCACertificates([loopbackTls.cert, ...systemCa]);
	const [origin, proxy] = await Promise.all([httpsOrigin(), track(startSocks5Proxy())]);
	const fetch = createEnvironmentProxyFetch(globalThis.fetch, { https_proxy: proxy.url });
	expect(await (await fetch(origin.url)).text()).toBe("secure origin");
	expect(proxy.destinations).toEqual([{ host: "127.0.0.1", port: Number(new URL(origin.url).port) }]);
});

it.each(["data", "http", "file"])("PAC over %s makes per-path routing decisions, with CONNECT for PROXY", async (scheme) => {
	const [origin, proxy] = await Promise.all([httpOrigin(), track(startHttpProxy())]);
	const authority = new URL(proxy.url).host;
	const script = `function FindProxyForURL(url, host) { return /\\/tunnel$/.test(url) ? "PROXY ${authority}" : "DIRECT"; }`;
	let pacUrl: string;
	if (scheme === "file") {
		const dir = await mkdtemp(join(tmpdir(), "environment-pac-"));
		close.push(() => rm(dir, { recursive: true, force: true }));
		const path = join(dir, "proxy.pac");
		await writeFile(path, script);
		pacUrl = `pac+${pathToFileURL(path).href}`;
	} else if (scheme === "http") {
		const pac = await track(listen(createServer((_request, response) => response.end(script))));
		pacUrl = `pac+${pac.url}/proxy.pac`;
	} else {
		pacUrl = `pac+data:application/x-ns-proxy-autoconfig,${encodeURIComponent(script)}`;
	}
	const fetch = createEnvironmentProxyFetch(globalThis.fetch, { http_proxy: pacUrl });
	expect(await (await fetch(`${origin.url}/direct`)).text()).toBe("origin");
	expect(proxy.tunnels).toEqual([]);
	expect(await (await fetch(`${origin.url}/tunnel`)).text()).toBe("origin");
	expect(proxy.forwarded).toEqual([]);
	expect(proxy.tunnels).toEqual([new URL(origin.url).host]);
});

it.each([false, true])("PAC rejects a failed CONNECT without sending origin credentials (backup: %s)", async (backup) => {
	const origin = await httpOrigin();
	let attempted = false;
	const server = createServer();
	server.on("connect", (request, socket, head) => {
		attempted = true;
		expect(request.headers.authorization).toBeUndefined();
		expect(head.length).toBe(0);
		socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
	});
	const proxy = await track(listen(server));
	const next = backup ? await track(startHttpProxy()) : undefined;
	const candidates = `PROXY ${new URL(proxy.url).host}${next ? `; PROXY ${new URL(next.url).host}` : ""}`;
	const script = `function FindProxyForURL() { return "${candidates}"; }`;
	const fetch = createEnvironmentProxyFetch(globalThis.fetch, { HTTP_PROXY: `pac+data:,${encodeURIComponent(script)}` });
	const result = fetch(origin.url, { headers: { authorization: "Bearer test-origin-key" } });
	if (next) {
		expect(await (await result).text()).toBe("origin");
		expect(next.tunnels).toEqual([new URL(origin.url).host]);
	} else {
		await expect(result).rejects.toThrow("fetch failed");
	}
	expect(attempted).toBe(true);
});

it.each(["abort", "timeout"])("closes a silent PAC CONNECT socket on %s", async (mode) => {
	const origin = await httpOrigin();
	const server = createServer();
	const connected = once(server, "connect");
	const proxy = await track(listen(server));
	const script = `function FindProxyForURL() { return "PROXY ${new URL(proxy.url).host}"; }`;
	const fetch = createEnvironmentProxyFetch(globalThis.fetch, { HTTP_PROXY: `pac+data:,${encodeURIComponent(script)}` });
	const controller = new AbortController();
	const request = new Request(origin.url, { signal: controller.signal });
	const failed = expect(fetch(request)).rejects.toThrow(mode === "abort" ? /abort/i : "fetch failed");
	const [, socket] = await connected;
	const closed = once(socket, "close");
	socket.once("end", () => socket.end());
	socket.resume();
	if (mode === "abort") controller.abort();
	await Promise.all([failed, closed]);
}, 15_000);

it("abandons a stalled remote PAC download and reloads it on the next request", async () => {
	const [origin, proxy] = await Promise.all([httpOrigin(), track(startHttpProxy())]);
	const script = `function FindProxyForURL() { return "PROXY ${new URL(proxy.url).host}"; }`;
	const server = createServer();
	let downloads = 0;
	server.on("request", (_request, response) => {
		if (++downloads > 1) response.end(script);
	});
	const started = once(server, "request");
	const pac = await track(listen(server));
	const fetch = createEnvironmentProxyFetch(globalThis.fetch, { HTTP_PROXY: `pac+${pac.url}/proxy.pac` });
	const controller = new AbortController();
	const failed = expect(fetch(origin.url, { signal: controller.signal })).rejects.toThrow(/abort/i);
	const [, stalled] = await started;
	const closed = once(stalled, "close");
	controller.abort();
	await Promise.all([failed, closed]);
	expect(await (await fetch(origin.url)).text()).toBe("origin");
	expect(downloads).toBe(2);
	expect(proxy.tunnels).toEqual([new URL(origin.url).host]);
});
