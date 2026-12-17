import { EventEmitter, addAbortListener, once } from "node:events";
import { Socket, isIP } from "node:net";
import { ProxyAgent as NodeProxyAgent, proxies } from "proxy-agent";
import { Agent, Client, ProxyAgent } from "undici";
import { raceWithAbortSignal } from "./abort.js";
const HTTP_PROXY = ["npm_config_http_proxy", "http_proxy"];
const HTTPS_PROXY = ["npm_config_https_proxy", "https_proxy"];
const FALLBACK_PROXY = ["npm_config_proxy", "all_proxy"];
const PROTOCOL_PROXY = new Map([
    ["http", HTTP_PROXY],
    ["https", HTTPS_PROXY],
    ["ws", ["ws_proxy", ...HTTP_PROXY]],
    ["wss", ["wss_proxy", ...HTTPS_PROXY]],
]);
function envValue(keys, env) {
    for (const source of [env, process.env]) {
        for (const key of keys) {
            const value = source?.[key]?.trim() || source?.[key.toUpperCase()]?.trim();
            if (value)
                return value;
        }
    }
}
function bypassProxy(url, noProxy) {
    if (noProxy === "*")
        return true;
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const port = Number(url.port) || (url.protocol === "https:" || url.protocol === "wss:" ? 443 : 80);
    // Pi treats unprefixed, dotted and wildcard domains alike: all match the root and subdomains.
    return noProxy.toLowerCase().split(/[,\s]+/).some((entry) => {
        const qualified = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(entry);
        if (qualified && Number(qualified[2]) && Number(qualified[2]) !== port)
            return false;
        const bare = (qualified?.[1] ?? entry).replace(/^\[|\]$/g, "").replace(/^\*?\.|^\*/, "");
        const domain = isIP(bare) === 6 ? URL.parse(`http://[${bare}]`)?.hostname.slice(1, -1) ?? bare : bare;
        return !!domain && (hostname === domain || hostname.endsWith(`.${domain}`));
    });
}
export function resolveEnvironmentProxy(target, env) {
    const url = typeof target === "string" ? URL.parse(target) : target;
    if (!url)
        return undefined;
    const protocol = url.protocol.slice(0, -1);
    const aliases = PROTOCOL_PROXY.get(protocol);
    if (!aliases || bypassProxy(url, envValue(["npm_config_noproxy", "npm_config_no_proxy", "no_proxy"], env) ?? ""))
        return undefined;
    const secure = protocol === "https" || protocol === "wss";
    const primary = envValue(aliases, env);
    const httpFallback = secure && !primary ? envValue(HTTP_PROXY, env) : undefined;
    const proxy = primary || httpFallback || envValue(FALLBACK_PROXY, env);
    if (!proxy || proxy.includes("://") || /^pac\+data:/i.test(proxy))
        return proxy;
    return `${secure && !httpFallback ? "https" : "http"}://${proxy}`;
}
const PAC_CONNECT_TIMEOUT_MS = 10_000;
async function loadPacAgent(proxy, signal) {
    const Constructor = await proxies["pac+data"][1]();
    const settings = { signal, timeout: PAC_CONNECT_TIMEOUT_MS };
    const loader = new Constructor(proxy, settings);
    if (!("getResolver" in loader) || typeof loader.getResolver !== "function")
        throw new Error("PAC resolver unavailable");
    return { Constructor, getResolver: loader.getResolver.bind(loader) };
}
function pacConnector(proxy) {
    let loader;
    return async (target, options, incomingSignal) => {
        incomingSignal?.throwIfAborted();
        if (!loader) {
            const controller = new AbortController();
            loader = { controller, agent: loadPacAgent(proxy, controller.signal) };
        }
        const active = loader;
        let loading = true;
        const controller = new AbortController();
        const signal = controller.signal;
        const deadline = setTimeout(() => controller.abort(new Error("PAC connection setup timed out")), PAC_CONNECT_TIMEOUT_MS);
        deadline.unref();
        const incomingAbort = incomingSignal && addAbortListener(incomingSignal, () => controller.abort(incomingSignal.reason));
        const connect = async () => {
            const { Constructor, getResolver } = await active.agent;
            signal.throwIfAborted();
            const resolve = await getResolver();
            loading = false;
            const settings = { signal, timeout: PAC_CONNECT_TIMEOUT_MS };
            const agent = Object.assign(new Constructor(proxy, settings), {
                // Cache PAC loading/compilation, not the signal used to dial each candidate.
                getResolver: async () => async () => {
                    const result = await resolve(target);
                    signal.throwIfAborted();
                    return result;
                },
            });
            let connectStatus;
            const request = Object.assign(new EventEmitter(), {
                path: target.href,
                // PAC uses CONNECT for upgrades, which lets it supply a raw socket.
                getHeader: (name) => name === "upgrade" ? "websocket" : undefined,
                destroy() { },
            }).on("proxyConnect", ({ statusCode }) => { connectStatus = statusCode; })
                .on("proxy", ({ socket }) => {
                const status = connectStatus;
                connectStatus = undefined;
                if (signal.aborted) {
                    socket?.destroy();
                    signal.throwIfAborted();
                }
                // The CONNECT agent already closed the proxy socket and returned a dummy
                // socket. Reject that candidate inside PAC's failover loop.
                if (socket && status !== undefined && status !== 200) {
                    socket.destroy();
                    throw new Error(`PAC proxy CONNECT failed (${status})`);
                }
            });
            const connectOptions = { ...options, signal };
            const socket = await agent.connect(request, connectOptions);
            if (!(socket instanceof Socket))
                throw new Error("Proxy did not provide a socket");
            try {
                signal.throwIfAborted();
                if (options.secureEndpoint)
                    await once(socket, "secureConnect", { signal });
                socket.setTimeout(0);
                return socket;
            }
            catch (error) {
                socket.destroy();
                throw error;
            }
        };
        try {
            return await raceWithAbortSignal(connect(), signal);
        }
        finally {
            // Never leave a stalled shared resolver promise for the next request.
            if (loading && loader === active) {
                loader = undefined;
                active.controller.abort(signal.reason);
            }
            clearTimeout(deadline);
            incomingAbort?.[Symbol.dispose]();
        }
    };
}
export function createWebSocketProxyAgent(proxy) {
    if (!proxy)
        return undefined;
    if (!URL.parse(proxy)?.protocol.startsWith("pac+"))
        return new NodeProxyAgent({ getProxyForUrl: () => proxy });
    const dial = pacConnector(proxy);
    return Object.assign(new NodeProxyAgent(), {
        async connect(req, options) {
            const host = options.host ?? "";
            const authority = `${isIP(host) === 6 ? `[${host}]` : host}:${options.port}`;
            const target = new URL(`${options.secureEndpoint ? "https" : "http"}://${authority}${req.path}`);
            const controller = new AbortController();
            const abort = () => controller.abort();
            req.once("close", abort);
            try {
                const socket = await dial(target, options, controller.signal);
                req.once("socket", () => socket.resume());
                return socket;
            }
            finally {
                req.off("close", abort);
            }
        },
    });
}
function socketConnector(proxy, protocol) {
    const createAgent = async () => {
        const Constructor = await proxies[protocol][1]();
        return new Constructor(proxy.href);
    };
    let agent;
    return (options, callback) => {
        const connect = async () => {
            const request = Object.assign(new EventEmitter(), { destroy() { } });
            const secureEndpoint = options.protocol === "https:";
            const socket = await (await (agent ??= createAgent())).connect(request, {
                host: options.hostname.replace(/^\[|\]$/g, ""),
                port: Number(options.port) || (secureEndpoint ? 443 : 80),
                secureEndpoint,
                servername: options.servername,
            });
            if (!(socket instanceof Socket))
                throw new Error("Proxy did not provide a socket");
            if (secureEndpoint)
                await once(socket, "secureConnect");
            return socket;
        };
        void connect().then((socket) => {
            callback(null, socket);
            socket.resume();
        }, (error) => callback(error, null));
    };
}
const routes = new Map();
const directAgent = new Agent();
function dispatchTarget({ origin, path }) {
    // A path starting with // still belongs to this origin; don't resolve it as a URL reference.
    return new URL(new URL(origin).origin + path);
}
function proxyRoute(proxyValue) {
    const cached = routes.get(proxyValue);
    if (cached)
        return cached;
    const proxy = URL.parse(proxyValue);
    if (!proxy)
        throw new Error("Invalid environment proxy URL");
    const protocol = proxy.protocol.slice(0, -1);
    if (!Object.hasOwn(proxies, protocol))
        throw new Error(`Unsupported environment proxy protocol: ${proxy.protocol}`);
    const authorization = proxy.username || proxy.password
        ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`
        : undefined;
    let route;
    if (protocol === "http" || protocol === "https") {
        route = new ProxyAgent({ uri: proxy.href, proxyTunnel: false, token: authorization });
        if (protocol === "https") {
            // Undici only forwards (without CONNECT) when both endpoints use HTTP.
            const tunnel = route;
            const forward = new Client(proxy.origin);
            route = {
                dispatch(opts, handler) {
                    if (new URL(opts.origin).protocol !== "http:")
                        return tunnel.dispatch(opts, handler);
                    const target = dispatchTarget(opts);
                    const headers = new Headers();
                    const raw = opts.headers;
                    if (Array.isArray(raw)) {
                        for (let i = 0; i < raw.length; i += 2)
                            headers.append(raw[i], raw[i + 1]);
                    }
                    else if (raw) {
                        for (const [name, values] of Object.entries(raw)) {
                            for (const value of [values].flat())
                                if (value !== undefined)
                                    headers.append(name, value);
                        }
                    }
                    if (!headers.has("host"))
                        headers.set("host", target.host);
                    headers.delete("proxy-authorization");
                    if (authorization)
                        headers.set("proxy-authorization", authorization);
                    return forward.dispatch({ ...opts, origin: proxy.origin, path: target.href, headers: Object.fromEntries(headers) }, handler);
                },
                async close() { await Promise.all([forward.close(), tunnel.close()]); },
            };
        }
    }
    else if (protocol.startsWith("pac+")) {
        const dial = pacConnector(proxy.href);
        route = {
            dispatch(opts, handler, signal) {
                // PAC may route two paths on the same origin differently.
                const target = dispatchTarget(opts);
                const secureEndpoint = target.protocol === "https:";
                const client = new Client(target.origin, {
                    connect(options, callback) {
                        void dial(target, {
                            host: options.hostname.replace(/^\[|\]$/g, ""),
                            port: Number(options.port) || (secureEndpoint ? 443 : 80),
                            secureEndpoint,
                            servername: options.servername,
                        }, signal).then((socket) => {
                            callback(null, socket);
                            socket.resume();
                        }, (error) => callback(error, null));
                    },
                });
                try {
                    return client.dispatch(opts, handler);
                }
                finally {
                    void client.close().catch(() => { });
                }
            },
            async close() { },
        };
    }
    else {
        route = new Agent({ connect: socketConnector(proxy, protocol) });
    }
    if (routes.size === 20) {
        const [oldest, previous] = routes.entries().next().value;
        routes.delete(oldest);
        void previous.close().catch(() => { });
    }
    routes.set(proxyValue, route);
    return route;
}
export function createEnvironmentProxyFetch(fetchImpl = globalThis.fetch, env) {
    return (input, init) => {
        if (!envValue(HTTP_PROXY, env) && !envValue(HTTPS_PROXY, env) && !envValue(FALLBACK_PROXY, env)) {
            return fetchImpl(input, init);
        }
        const direct = init?.dispatcher ?? directAgent;
        const signal = init?.signal === null ? undefined : init?.signal ?? (input instanceof Request ? input.signal : undefined);
        const dispatcher = {
            dispatch(opts, handler) {
                // Fetch keeps this dispatcher across redirects; evaluate the destination on each hop.
                const proxy = resolveEnvironmentProxy(new URL(opts.origin), env);
                return proxy ? proxyRoute(proxy).dispatch(opts, handler, signal) : direct.dispatch(opts, handler);
            },
        };
        const proxied = { ...init, dispatcher };
        return fetchImpl(input, proxied);
    };
}
