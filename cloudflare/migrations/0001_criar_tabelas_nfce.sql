-- Tabelas do NFCe Reader (D1 na Cloudflare ou SQLite local/Railway).
-- O app tambem roda este arquivo ao iniciar (tudo com IF NOT EXISTS),
-- entao aplicar pelo wrangler e opcional, mas recomendado.

-- Pessoas que podem entrar no app. senha_hash fica vazio para quem entra pelo Google.
CREATE TABLE IF NOT EXISTS nfce_usuarios (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    nome TEXT NOT NULL DEFAULT '',
    senha_hash TEXT,
    google_sub TEXT UNIQUE,
    criado_em TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    ultimo_login_em TEXT
);

-- Uma linha por NFC-e lida. A mesma nota nao entra duas vezes para a mesma pessoa.
-- sessao_encerrada_em vazio = nota da "Sessao atual" da tela; preenchido = historico.
CREATE TABLE IF NOT EXISTS nfce_notas_lidas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    usuario_id INTEGER NOT NULL REFERENCES nfce_usuarios(id) ON DELETE CASCADE,
    chave_acesso TEXT NOT NULL,
    url_qrcode TEXT NOT NULL,
    estabelecimento TEXT NOT NULL DEFAULT '',
    valor_total REAL NOT NULL DEFAULT 0,
    quantidade_itens INTEGER NOT NULL DEFAULT 0,
    lida_em TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    sessao_encerrada_em TEXT,
    UNIQUE (usuario_id, chave_acesso)
);

CREATE INDEX IF NOT EXISTS idx_nfce_notas_lidas_usuario
    ON nfce_notas_lidas (usuario_id, sessao_encerrada_em);

-- Itens (produtos) de cada nota, com os textos como vieram da pagina da Sefaz.
CREATE TABLE IF NOT EXISTS nfce_itens_das_notas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nota_id INTEGER NOT NULL REFERENCES nfce_notas_lidas(id) ON DELETE CASCADE,
    usuario_id INTEGER NOT NULL REFERENCES nfce_usuarios(id) ON DELETE CASCADE,
    ordem INTEGER NOT NULL DEFAULT 0,
    estabelecimento TEXT NOT NULL DEFAULT '',
    produto TEXT NOT NULL DEFAULT '',
    quantidade TEXT NOT NULL DEFAULT '',
    unidade TEXT NOT NULL DEFAULT '',
    valor_total TEXT NOT NULL DEFAULT '',
    desconto TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_nfce_itens_das_notas_nota
    ON nfce_itens_das_notas (nota_id);
CREATE INDEX IF NOT EXISTS idx_nfce_itens_das_notas_usuario
    ON nfce_itens_das_notas (usuario_id);
