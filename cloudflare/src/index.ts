/**
 * Worker do NFCe Reader na Cloudflare.
 *
 * - Toda requisicao do navegador vai para o Container (Flask + Scrapy, o mesmo app Python).
 * - O Container nao tem disco permanente. Para gravar as notas, o Python faz
 *   POST http://nfce-d1.internal/query. Esse host nao existe na Internet: o handler
 *   abaixo intercepta a chamada e executa o SQL no banco D1 (binding NFCE_DB).
 *   Assim nenhum token da Cloudflare precisa ficar dentro do container.
 */
import { Container, ContainerProxy, getContainer } from "@cloudflare/containers";
import { executarNoD1 } from "./d1-proxy";

// Necessario para a interceptacao de saida (outbound) do Container funcionar.
export { ContainerProxy };

export interface Env {
	NFCE_APP: DurableObjectNamespace<NfceApp>;
	NFCE_DB: D1Database;
	FLASK_ENV?: string;
	// Secrets (wrangler secret put ...). Nenhum valor fica no repositorio.
	SECRET_KEY: string;
	GOOGLE_CLIENT_ID?: string;
	GOOGLE_CLIENT_SECRET?: string;
	GOOGLE_REDIRECT_URI?: string;
	NFCE_EMAILS_PERMITIDOS?: string;
}

const D1_HOST = "nfce-d1.internal";
export class NfceApp extends Container<Env> {
	defaultPort = 8080;
	// Desliga o container depois de 15 minutos sem uso (a proxima visita liga de novo).
	sleepAfter = "15m";
	// Precisa de Internet para baixar as paginas da Sefaz.
	enableInternet = true;

	static outboundByHost = {
		[D1_HOST]: (request: Request, env: unknown) => executarNoD1(request, (env as Env).NFCE_DB),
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
			return new Response("Configure o secret SECRET_KEY (wrangler secret put SECRET_KEY).", { status: 500 });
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
