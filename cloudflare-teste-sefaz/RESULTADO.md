# Resultado do teste (10/12/2026, horário de Brasília)

Não foi achada nenhuma URL de nota real pública e utilizável; os testes usaram chaves FICTÍCIAS de 44 dígitos com
dígito verificador válido (CNPJ 11.222.333/0001-81). Portanto NÃO foi possível confirmar que os campos da nota
(`div.txtTopo`, `tr[id^='Item +']`, ...) aparecem a partir da Cloudflare, só que o portal responde (ou não) à Cloudflare.

Worker na Cloudflare (colo IAD) x curl no computador local (IP residencial no PR):

| UF | Cloudflare (Worker) | Local (curl, mesmo User-Agent do spider) |
|----|---------------------|-------------------------------------------|
| PR | 200, página do portal ("Chave de Acesso ... nao consta na base de dados da SEFAZ") | 200, mas desafio JavaScript do F5 (TSPD), sem conteúdo |
| SP | "Request Rejected" (WAF) ou erro 520 | "Request Rejected" com o UA do spider; página normal com UA "Mozilla/5.0" |
| MG | 200, página de consulta | 200, página de consulta |
| RS | 200, "238 - NFCe emitida ainda não consta na nossa base" | idem |
| RJ | 200, página dizendo que bloqueia IPs (Cloudflare bloqueada) | conexão sem resposta (http) |
| BA, GO, DF, PE | 200, página do portal | sem resposta (http, porta 80) |

Observação PR: com cabeçalhos completos de navegador (Accept, Accept-Language, Sec-Fetch-*), a Cloudflare também recebe o desafio TSPD.
O spider Scrapy atual, rodado localmente, recebe o desafio TSPD do PR (0 itens).
