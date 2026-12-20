import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, request, type RequestListener } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, createServer as createTcpServer, type AddressInfo, type Server, type Socket } from "node:net";

// Public test-only identity, trusted only inside the tests that start TLS loopback servers.
export const loopbackTls = {
	cert: readFileSync(new URL("./loopback-cert.pem", import.meta.url), "utf8"),
	key: readFileSync(new URL("./loopback-key.pem", import.meta.url), "utf8"),
};

export async function listen(server: Server, protocol = "http") {
	const sockets = new Set<Socket>();
	server.on("connection", (socket: Socket) => {
		sockets.add(socket);
		socket.on("error", () => {});
		socket.once("close", () => sockets.delete(socket));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return {
		url: `${protocol}://127.0.0.1:${(server.address() as AddressInfo).port}`,
		close: () => {
			for (const socket of sockets) socket.destroy();
			return new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

export function conflictingProxyEnv(proxy: string) {
	return {
		HTTP_PROXY: proxy, HTTPS_PROXY: proxy, WS_PROXY: proxy, WSS_PROXY: proxy, ALL_PROXY: proxy,
		http_proxy: proxy, https_proxy: proxy, ws_proxy: proxy, wss_proxy: proxy, all_proxy: proxy,
		npm_config_proxy: proxy, npm_config_http_proxy: proxy, npm_config_https_proxy: proxy,
		NO_PROXY: "*", no_proxy: "*", npm_config_no_proxy: "*", npm_config_noproxy: "*",
	};
}

export async function startHttpProxy(secure = false) {
	const forwarded: Array<{ url: string; authorization?: string }> = [];
	const tunnels: string[] = [];
	const forward: RequestListener = (incoming, outgoing) => {
		const target = new URL(incoming.url!);
		forwarded.push({ url: target.href, authorization: incoming.headers["proxy-authorization"] });
		if (target.protocol !== "http:" || target.hostname !== "127.0.0.1") {
			outgoing.writeHead(502).end();
			return;
		}
		const headers = { ...incoming.headers };
		delete headers["proxy-authorization"];
		const upstream = request(target, { method: incoming.method, headers }, (reply) => {
			outgoing.writeHead(reply.statusCode!, reply.headers);
			reply.pipe(outgoing);
		});
		upstream.on("error", () => outgoing.destroy());
		incoming.pipe(upstream);
	};
	const server = secure ? createHttpsServer(loopbackTls, forward) : createServer(forward);
	server.on("connect", (incoming, downstream, head) => {
		const authority = incoming.url!;
		tunnels.push(authority);
		const target = new URL(`http://${authority}`);
		if (target.hostname !== "127.0.0.1") {
			downstream.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
			return;
		}
		const upstream = connect(Number(target.port), target.hostname, () => {
			downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length) upstream.write(head);
			downstream.pipe(upstream).pipe(downstream);
		});
		upstream.on("error", () => downstream.destroy());
		downstream.on("close", () => upstream.destroy());
	});
	return { ...await listen(server, secure ? "https" : "http"), forwarded, tunnels };
}

export async function startSocks5Proxy() {
	const destinations: Array<{ host: string; port: number }> = [];
	const server = createTcpServer((socket) => {
		let pending = Buffer.alloc(0);
		let greeted = false;
		const handshake = (chunk: Buffer) => {
			pending = Buffer.concat([pending, chunk]);
			if (!greeted) {
				if (pending.length < 2 || pending.length < 2 + pending[1]) return;
				if (pending[0] !== 5) return socket.destroy();
				pending = pending.subarray(2 + pending[1]);
				greeted = true;
				socket.write(Buffer.from([5, 0]));
			}
			if (pending.length < 5) return;
			const offset = pending[3] === 1 ? 8 : pending[3] === 3 ? 5 + pending[4] : 0;
			if (!offset || pending[1] !== 1) return socket.destroy();
			if (pending.length < offset + 2) return;
			const host = pending[3] === 1 ? [...pending.subarray(4, 8)].join(".") : pending.toString("utf8", 5, offset);
			const port = pending.readUInt16BE(offset);
			destinations.push({ host, port });
			if (host !== "127.0.0.1" && host !== "proxy-only.invalid") return socket.destroy();
			socket.off("data", handshake);
			const upstream = connect(port, "127.0.0.1", () => {
				socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
				socket.pipe(upstream).pipe(socket);
			});
			upstream.on("error", () => socket.destroy());
			socket.on("close", () => upstream.destroy());
		};
		socket.on("data", handshake);
	});
	return { ...await listen(server, "socks5"), destinations };
}
