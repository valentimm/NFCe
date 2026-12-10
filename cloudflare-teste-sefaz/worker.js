// Worker TEMPORÁRIO de teste: a Sefaz aceita acessos vindos da Cloudflare?
// Uso: GET /?token=<TOKEN>&url=<URL-da-nota-NFC-e>&mode=spider|browser|simples
// Faz o mesmo pedido que o spider Scrapy (User-Agent de navegador) e devolve um
// diagnóstico em JSON. Só aceita hosts de portais fiscais. Não guarda nada.
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const HOST_OK = /(^|\.)(fazenda\.pr\.gov\.br|sefa\.pr\.gov\.br|fazenda\.sp\.gov\.br|sefaz\.[a-z]{2}\.gov\.br|sefaz\.rs\.gov\.br|svrs\.rs\.gov\.br|fazenda\.[a-z]{2}\.gov\.br|sefin\.[a-z]{2}\.gov\.br)$/i;

export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    if (u.searchParams.get("token") !== env.TOKEN) return new Response("forbidden", { status: 403 });
    const target = u.searchParams.get("url");
    const mode = u.searchParams.get("mode") || "spider"; // spider | browser
    const out = { cf: { colo: request.cf?.colo, country: request.cf?.country, asn: request.cf?.asn } };
    if (!target) return Response.json(out);
    let t;
    try { t = new URL(target); } catch { return Response.json({ ...out, erro: "url inválida" }, { status: 400 }); }
    if (!HOST_OK.test(t.hostname)) return Response.json({ ...out, erro: "host não permitido: " + t.hostname }, { status: 400 });

    const headers = { "User-Agent": mode === "simples" ? "Mozilla/5.0" : UA };
    if (mode === "browser") Object.assign(headers, {
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8", "Upgrade-Insecure-Requests": "1",
      "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "none",
    });
    const t0 = Date.now();
    try {
      const r = await fetch(target, { headers, redirect: "follow" });
      const html = await r.text();
      const text = html.replace(/<script[\s\S]*?<\/script>/gi, "<script/>").replace(/<style[\s\S]*?<\/style>/gi, "");
      const has = (s) => html.includes(s);
      return Response.json({
        ...out, mode, alvo: t.origin + t.pathname, ms: Date.now() - t0,
        status: r.status, url_final: r.url.split("?")[0], redirecionado: r.redirected,
        content_type: r.headers.get("content-type"), tamanho_bytes: html.length,
        marcadores: {
          "div.txtTopo": has("txtTopo"), "#u20": has('id="u20"') || has("id='u20'"),
          "tr[id^='Item +']": /id=["']Item \+/.test(html), "span.txtTit2": has("txtTit2"),
          "span.Rqtd": has("Rqtd"), "span.RUN": has("RUN"), "span.totalNumb": has("totalNumb"),
          "desafio_F5_TSPD": has("TSPD"), "request_rejected": /Request Rejected/i.test(html),
          "enable_javascript": /enable JavaScript/i.test(html),
        },
        inicio_html_sem_scripts: text.slice(0, 3000),
      });
    } catch (e) {
      return Response.json({ ...out, erro: String(e), ms: Date.now() - t0 }, { status: 502 });
    }
  },
};
