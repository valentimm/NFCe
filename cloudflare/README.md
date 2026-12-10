# NFCe Reader na Cloudflare (Containers + D1)

Branch `cloudflare/containers`. **Nada foi criado nem publicado na Cloudflare.** Este guia
lista o que falta fazer quando você quiser subir.

## O que foi feito

- **O app continua em Python.** O mesmo Flask + Scrapy roda num
  [Cloudflare Container](https://developers.cloudflare.com/containers/) (imagem do `Dockerfile`
  da raiz). Um Worker pequeno (`cloudflare/src/index.ts`) recebe as visitas e repassa tudo
  para o container.
- **As notas ficam no D1**, não em arquivo (o disco do container some quando ele desliga).
  O Python faz `POST http://nfce-d1.internal/query`. Esse endereço não existe na Internet:
  o Worker intercepta a chamada (interceptação de saída do Container) e roda o SQL no banco D1.
  Não há token da Cloudflare dentro do container.
- **Tabelas** (`cloudflare/migrations/0001_criar_tabelas_nfce.sql`):
  - `nfce_usuarios`: quem pode entrar (e-mail, nome, hash da senha ou id do Google);
  - `nfce_notas_lidas`: uma linha por NFC-e lida, por pessoa (chave de acesso, loja, total,
    data). A mesma nota não entra duas vezes para a mesma pessoa;
  - `nfce_itens_das_notas`: os produtos de cada nota.
- **Login**: cada pessoa vê só as próprias notas.
  - E-mail e senha funcionam já, sem configurar nada.
  - "Entrar com Google" aparece sozinho quando `GOOGLE_CLIENT_ID` e `GOOGLE_CLIENT_SECRET`
    estão configurados.
  - `NFCE_EMAILS_PERMITIDOS` (opcional) limita quem pode criar conta.
- **"Nova sessão"** agora tira as notas da tela, mas elas continuam guardadas (histórico).
  "Limpar tudo" apaga todas as notas da pessoa logada. `GET /api/notas` lista o histórico e
  `?escopo=todas` em `/api/data`, `/api/report`, `/api/stats` e `/api/download` inclui o histórico.
- **Railway continua funcionando** com o `Procfile`: sem D1, o app usa SQLite em
  `NFCE_DATA_DIR/nfce.db`. Muda uma coisa: agora o Railway também pede login. O CSV antigo
  pode ser importado com `python -m nfce_web.importar_csv nfc_data.csv seu@email`.

## O que você precisa decidir

1. **Tipo de login.** Já funciona com e-mail e senha. Se quiser Google, é preciso criar um
   cliente OAuth no Google Cloud (passo 4 abaixo). Outra opção sem código é colocar o
   Cloudflare Access na frente; avise se preferir esse caminho.
2. **Quem pode usar.** Qualquer pessoa pode criar conta, ou só uma lista de e-mails
   (`NFCE_EMAILS_PERMITIDOS`)?
3. **Endereço.** `nfce-reader.<sua-conta>.workers.dev` ou um subdomínio seu, por exemplo
   `nfce.mvalentim.dev` (o DNS está na Squarespace, então precisaria apontar para a Cloudflare).
4. **Dados atuais do Railway.** Importar o CSV atual para a sua conta ou começar do zero.

## O que falta criar na Cloudflare (só quando você mandar subir)

Precisa do Docker rodando no computador que fizer o deploy (o wrangler monta a imagem).

```bash
cd cloudflare
npm install
npx wrangler login

# 1) Banco D1 (copie o database_id que aparecer para wrangler.jsonc)
npx wrangler d1 create nfce-reader

# 2) Tabelas (o app também cria sozinho ao iniciar, com IF NOT EXISTS)
npm run db:migrate:remote

# 3) Chave que assina o login (obrigatória)
python3 -c "import secrets; print(secrets.token_hex(32))" | npx wrangler secret put SECRET_KEY

# 4) Google (opcional): crie um "ID do cliente OAuth" do tipo Aplicativo da Web em
#    https://console.cloud.google.com/apis/credentials com o redirecionamento
#    https://SEU-ENDERECO/login/google/callback
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET

# 5) Opcional: limitar quem entra
npx wrangler secret put NFCE_EMAILS_PERMITIDOS   # ex.: voce@gmail.com,noiva@gmail.com

# 6) Publicar Worker + Container
npm run deploy
```

O primeiro acesso depois de um tempo parado demora alguns segundos (o container liga sob
demanda e desliga após 15 min sem uso; `sleepAfter` em `src/index.ts`).

## Testar no computador (sem Cloudflare)

```bash
# testes do Python
python -m unittest discover -s tests

# app com SQLite local
python app.py

# app falando com um D1 LOCAL (Miniflare), usando o mesmo handler do Worker
cd cloudflare && npm install && npm run d1:local-proxy      # terminal 1
NFCE_DB_BACKEND=d1 NFCE_D1_PROXY_URL=http://127.0.0.1:8787/query python app.py   # terminal 2
```

## Observações

- O wrangler avisa que o Container usa a política de agendamento "default". A classe
  `Container` do pacote `@cloudflare/containers` (usada aqui pela interceptação de saída)
  ainda não suporta a política nova `durable_object`. Como o container não guarda dados
  (tudo está no D1), migrar depois é simples.
- `instance_type: basic` (1/4 de vCPU, 1 GiB) deve bastar para Flask + Scrapy; ajuste em
  `wrangler.jsonc` se ficar lento.
- O teste de 10/12 (`cloudflare/teste-sefaz`) mostrou que a Sefaz do PR responde a pedidos
  saindo da Cloudflare; ainda vale confirmar com uma nota real depois de subir.
