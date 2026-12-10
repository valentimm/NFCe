// Teste local: sobe em http://127.0.0.1:8787/query o mesmo handler do Worker
// (src/d1-proxy.ts) usando um D1 LOCAL do Miniflare (.wrangler/state). Nada vai para a Cloudflare.
// Uso: node scripts/d1-proxy-local.mjs  e rode o app com
//   NFCE_DB_BACKEND=d1 NFCE_D1_PROXY_URL=http://127.0.0.1:8787/query
import { createServer } from "node:http";
import { build } from "esbuild";
import { getPlatformProxy } from "wrangler";

const out = await build({ entryPoints: ["src/d1-proxy.ts"], bundle: true, format: "esm", write: false, platform: "neutral" });
const mod = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
const { env, dispose } = await getPlatformProxy({ configPath: "wrangler.jsonc", persist: true });

const port = Number(process.env.PORT || 8787);
createServer(async (req, res) => {
	const chunks = [];
	for await (const c of req) chunks.push(c);
	const request = new Request(`http://nfce-d1.internal${req.url}`, {
		method: req.method,
		headers: { "content-type": "application/json" },
		body: req.method === "POST" ? Buffer.concat(chunks) : undefined,
	});
	const response = await mod.executarNoD1(request, env.NFCE_DB);
	res.writeHead(response.status, { "content-type": "application/json" });
	res.end(await response.text());
}).listen(port, "127.0.0.1", () => console.log(`D1 local pronto em http://127.0.0.1:${port}/query`));

process.on("SIGTERM", async () => { await dispose(); process.exit(0); });
