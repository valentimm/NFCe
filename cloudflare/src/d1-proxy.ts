/**
 * Executa no D1 o SQL que o app Python manda para http://nfce-d1.internal/query.
 * Corpo: {"statements": [{"sql": "...", "params": [...]}, ...]}
 * Resposta: {"results": [{"rows": [...], "meta": {...}}, ...]} ou {"error": "..."}.
 * So o container do NFCe alcanca este endereco (interceptacao de saida do Container).
 */
const MAX_STATEMENTS = 500;

type Statement = { sql: string; params?: unknown[] };

export async function executarNoD1(request: Request, db: D1Database): Promise<Response> {
	const url = new URL(request.url);
	if (request.method !== "POST" || url.pathname !== "/query") {
		return Response.json({ error: "Use POST /query" }, { status: 404 });
	}

	let statements: Statement[];
	try {
		const body = (await request.json()) as { statements?: Statement[] };
		statements = body.statements ?? [];
	} catch {
		return Response.json({ error: "JSON invalido" }, { status: 400 });
	}
	if (!Array.isArray(statements) || statements.length === 0 || statements.length > MAX_STATEMENTS) {
		return Response.json({ error: "Envie de 1 a 500 instrucoes" }, { status: 400 });
	}
	if (statements.some((s) => typeof s?.sql !== "string" || (s.params !== undefined && !Array.isArray(s.params)))) {
		return Response.json({ error: "Instrucao invalida" }, { status: 400 });
	}

	try {
		// batch() roda tudo numa transacao: ou grava a nota com todos os itens, ou nada.
		const results = await db.batch(
			statements.map((s) => db.prepare(s.sql).bind(...(s.params ?? []))),
		);
		return Response.json({
			results: results.map((r) => ({ rows: r.results ?? [], meta: r.meta })),
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error("Erro no D1:", message);
		return Response.json({ error: message }, { status: 400 });
	}
}

