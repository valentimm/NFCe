/**
 * Worker do NFCe Reader na Cloudflare.
 *
 * - Toda requisicao do navegador vai para o Container (Flask + Scrapy, o mesmo app Python).
 * - O Container nao tem disco permanente. Para gravar as notas, o Python faz
 *   POST http://nfce-d1.internal/query. Esse host nao existe na Internet: o
 *   ContainerProxy abaixo intercepta a chamada e executa o SQL no banco D1
 *   (binding NFCE_DB). Assim nenhum token da Cloudflare precisa ficar dentro do container.
 *
 * Por que nao usar `static outboundByHost` da classe Container: em producao o
 * ContainerProxy roda separado e nao enxerga esse registro (a lista de hosts
 * chegava vazia e a chamada ao D1 voltava 530). Por isso o proxy trata o host
 * do D1 diretamente.
 */
import { Container, ContainerProxy as ContainerProxyBase, getContainer } from "@cloudflare/containers";
import { WorkerEntrypoint } from "cloudflare:workers";
import { executarNoD1 } from "./d1-proxy";

const D1_HOST = "nfce-d1.internal";

// O portal da Sefaz do Parana nao responde quando o container sai direto para a
// Internet (a leitura estourava o tempo de 30 s), mas responde normalmente quando
// quem busca e o Worker. Por isso o trafego HTTP e HTTPS para esses hosts passa
// pelo ContainerProxy, que faz a busca com fetch().
const HOSTS_VIA_WORKER = ["www.fazenda.pr.gov.br", "fazenda.pr.gov.br"];

export class ContainerProxy extends WorkerEntrypoint<Env> {
	async fetch(request: Request): Promise<Response> {
		const hostname = new URL(request.url).hostname.replace(/\.+$/, "");
		if (hostname === D1_HOST) {
			return executarNoD1(request, this.env.NFCE_DB);
		}
		if (HOSTS_VIA_WORKER.includes(hostname)) {
			const headers = new Headers(request.headers);
			headers.delete("accept-encoding");
			return fetch(new Request(request, { headers, redirect: "manual" }));
		}
		// Qualquer outro host interceptado segue o comportamento padrao da biblioteca.
		return new ContainerProxyBase(this.ctx, this.env).fetch(request);
	}
}

export interface Env {
	NFCE_APP: DurableObjectNamespace<NfceApp>;
	NFCE_DB: D1Database;
	FLASK_ENV?: string;
	// Secrets. Nenhum valor fica no repositorio.
	SECRET_KEY: string;
	GOOGLE_CLIENT_ID?: string;
	GOOGLE_CLIENT_SECRET?: string;
	GOOGLE_REDIRECT_URI?: string;
	NFCE_EMAILS_PERMITIDOS?: string;
}

export class NfceApp extends Container<Env> {
	defaultPort = 8080;
	// Desliga o container depois de 15 minutos sem uso (a proxima visita liga de novo).
	sleepAfter = "15m";
	// Precisa de Internet para baixar as paginas da Sefaz.
	enableInternet = true;
	// Faz o HTTPS para os hosts de HOSTS_VIA_WORKER tambem passar pelo Worker.
	// O Scrapy nao confere o certificado do portal, entao nao precisa confiar na CA da Cloudflare.
	interceptHttps = true;

	// Mantido para a biblioteca continuar interceptando o host do D1.
	static outboundByHost = {
		[D1_HOST]: (request: Request, env: unknown) => executarNoD1(request, (env as Env).NFCE_DB),
		...Object.fromEntries(HOSTS_VIA_WORKER.map((h) => [h, (request: Request) => fetch(request)])),
	};

	constructor(ctx: DurableObjectState<{}>, env: Env) {
		super(ctx, env);
		const vars: Record<string, string> = {
			FLASK_ENV: env.FLASK_ENV ?? "production",
			NFCE_DB_BACKEND: "d1",
			NFCE_D1_PROXY_URL: `http://${D1_HOST}/query`,
			SECRET_KEY: env.SECRET_KEY ?? "",
		};
		for (const key of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI", "NFCE_EMAILS_PERMITIDOS"] as const) {
			if (env[key]) vars[key] = env[key] as string;
		}
		this.envVars = vars;
	}

	override onStart() {
		console.log("Container do NFCe iniciado");
	}

	override onError(error: unknown) {
		console.error("Erro no container do NFCe:", error);
		throw error;
	}
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		if (!env.SECRET_KEY) {
			return new Response("Configure o secret SECRET_KEY.", { status: 500 });
		}
		const url = new URL(request.url);
		const headers = new Headers(request.headers);
		headers.set("X-Forwarded-Proto", url.protocol.replace(":", ""));
		headers.set("X-Forwarded-Host", url.host);
		headers.set("X-Forwarded-For", request.headers.get("CF-Connecting-IP") ?? "");

		// Uma instancia so atende todo mundo; cada pessoa ve apenas as proprias notas pelo login.
		const container = getContainer(env.NFCE_APP, "principal");
		return container.fetch(new Request(request, { headers }));
	},
} satisfies ExportedHandler<Env>;
