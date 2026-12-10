"""
Armazenamento persistente das notas, itens e usuarios.

Dois backends com o mesmo SQL (D1 e SQLite falam o mesmo dialeto):

- SQLite local: usado no computador e no Railway. Arquivo em NFCE_DATA_DIR/nfce.db.
- D1 (Cloudflare): usado dentro do Cloudflare Container. O disco do container e
  temporario, entao nada fica em arquivo. O Python faz POST em
  http://nfce-d1.internal/query; esse endereco nao existe na Internet: o Worker
  intercepta a requisicao (outbound handler do Container) e executa o SQL no
  binding D1. Nenhum token da Cloudflare fica dentro do container.

Escolha do backend: NFCE_DB_BACKEND=d1 ou sqlite (padrao sqlite).
"""

import json
import logging
import os
import re
import sqlite3
import threading
import urllib.error
import urllib.request

logger = logging.getLogger(__name__)

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCHEMA_FILE = os.path.join(BASE_DIR, "cloudflare", "migrations", "0001_criar_tabelas_nfce.sql")
D1_PROXY_URL_PADRAO = "http://nfce-d1.internal/query"

ITEM_FIELDS = ["Estabelecimento", "Produto", "Quantidade", "Unidade", "Valor_Total", "Desconto"]


class StorageError(RuntimeError):
    pass


def _schema_statements():
    with open(SCHEMA_FILE, encoding="utf-8") as f:
        text = f.read()
    text = re.sub(r"--[^\n]*", "", text)
    return [(stmt.strip(), []) for stmt in text.split(";") if stmt.strip()]


class SQLiteBackend:
    """SQLite em arquivo. Um lock simples basta para o volume de um app pessoal."""

    name = "sqlite"

    def __init__(self, path):
        self.path = path
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        self._lock = threading.Lock()

    def batch(self, statements):
        """Executa as instrucoes numa unica transacao e devolve as linhas de cada uma."""
        with self._lock:
            conn = sqlite3.connect(self.path, timeout=30)
            conn.row_factory = sqlite3.Row
            try:
                conn.execute("PRAGMA foreign_keys = ON")
                results = []
                with conn:
                    for sql, params in statements:
                        cur = conn.execute(sql, list(params or []))
                        results.append([dict(row) for row in cur.fetchall()])
                return results
            except sqlite3.IntegrityError as exc:
                raise IntegrityError(str(exc)) from exc
            finally:
                conn.close()


class D1Backend:
    """D1 via o outbound handler do Worker (ver cloudflare/src/index.ts)."""

    name = "d1"

    def __init__(self, url, timeout=20):
        self.url = url
        self.timeout = timeout

    def batch(self, statements):
        payload = json.dumps({
            "statements": [{"sql": sql, "params": list(params or [])} for sql, params in statements]
        }).encode("utf-8")
        headers = {"Content-Type": "application/json"}
        req = urllib.request.Request(self.url, data=payload, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                body = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            try:
                body = json.loads(exc.read().decode("utf-8"))
            except ValueError:
                body = {"error": f"HTTP {exc.code}"}
        except (urllib.error.URLError, TimeoutError, ValueError) as exc:
            raise StorageError(f"Falha ao falar com o D1: {exc}") from exc

        if body.get("error"):
            message = str(body["error"])
            if "UNIQUE constraint failed" in message:
                raise IntegrityError(message)
            raise StorageError(f"D1: {message}")
        return [result.get("rows", []) for result in body.get("results", [])]


class IntegrityError(StorageError):
    pass


def create_backend(data_dir):
    backend = (os.environ.get("NFCE_DB_BACKEND") or "sqlite").strip().lower()
    if backend == "d1":
        return D1Backend(os.environ.get("NFCE_D1_PROXY_URL") or D1_PROXY_URL_PADRAO)
    if backend != "sqlite":
        raise StorageError(f"NFCE_DB_BACKEND desconhecido: {backend}")
    return SQLiteBackend(os.environ.get("NFCE_SQLITE_PATH") or os.path.join(data_dir, "nfce.db"))


class NotesRepository:
    """Consultas do app. Toda leitura e escrita de notas e filtrada por usuario_id."""

    def __init__(self, backend):
        self.backend = backend
        self._schema_ready = False
        self._schema_lock = threading.Lock()

    def ensure_schema(self):
        if self._schema_ready:
            return
        with self._schema_lock:
            if not self._schema_ready:
                self.backend.batch(_schema_statements())
                self._schema_ready = True

    def _batch(self, statements):
        self.ensure_schema()
        return self.backend.batch(statements)

    def _one(self, sql, params=()):
        rows = self._batch([(sql, params)])[0]
        return rows[0] if rows else None

    # ---------- usuarios ----------
    def get_user(self, user_id):
        return self._one(
            "SELECT id, email, nome, google_sub, criado_em FROM nfce_usuarios WHERE id = ?", [user_id]
        )

    def get_user_by_email(self, email):
        return self._one("SELECT * FROM nfce_usuarios WHERE email = ?", [email.strip().lower()])

    def create_user(self, email, nome="", senha_hash=None, google_sub=None):
        email = email.strip().lower()
        self._batch([(
            "INSERT INTO nfce_usuarios (email, nome, senha_hash, google_sub) VALUES (?, ?, ?, ?)",
            [email, nome or "", senha_hash, google_sub],
        )])
        return self.get_user_by_email(email)

    def link_google(self, user_id, google_sub, nome=""):
        self._batch([(
            "UPDATE nfce_usuarios SET google_sub = ?, nome = CASE WHEN nome = '' THEN ? ELSE nome END WHERE id = ?",
            [google_sub, nome or "", user_id],
        )])

    def touch_login(self, user_id):
        self._batch([(
            "UPDATE nfce_usuarios SET ultimo_login_em = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?",
            [user_id],
        )])

    # ---------- notas ----------
    def find_note(self, user_id, chave_acesso):
        return self._one(
            "SELECT id, lida_em, sessao_encerrada_em FROM nfce_notas_lidas WHERE usuario_id = ? AND chave_acesso = ?",
            [user_id, chave_acesso],
        )

    def save_note(self, user_id, chave_acesso, url, rows, estabelecimento, valor_total):
        """Grava a nota e seus itens numa transacao so (batch do D1 tambem e atomico)."""
        nota_id_sql = "(SELECT id FROM nfce_notas_lidas WHERE usuario_id = ? AND chave_acesso = ?)"
        statements = [(
            "INSERT INTO nfce_notas_lidas (usuario_id, chave_acesso, url_qrcode, estabelecimento, valor_total, quantidade_itens) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            [user_id, chave_acesso, url, estabelecimento or "", float(valor_total or 0), len(rows)],
        )]
        for ordem, row in enumerate(rows, start=1):
            statements.append((
                "INSERT INTO nfce_itens_das_notas (nota_id, usuario_id, ordem, estabelecimento, produto, quantidade, unidade, valor_total, desconto) "
                f"VALUES ({nota_id_sql}, ?, ?, ?, ?, ?, ?, ?, ?)",
                [user_id, chave_acesso, user_id, ordem]
                + [str(row.get(field, "") or "") for field in ITEM_FIELDS],
            ))
        self._batch(statements)

    def list_items(self, user_id, only_current_session=True):
        session_filter = "AND n.sessao_encerrada_em IS NULL" if only_current_session else ""
        rows = self._batch([(
            "SELECT i.estabelecimento, i.produto, i.quantidade, i.unidade, i.valor_total, i.desconto, n.lida_em "
            "FROM nfce_itens_das_notas i JOIN nfce_notas_lidas n ON n.id = i.nota_id "
            f"WHERE i.usuario_id = ? AND n.usuario_id = ? {session_filter} "
            "ORDER BY n.lida_em, n.id, i.ordem",
            [user_id, user_id],
        )])[0]
        return [
            {
                "Estabelecimento": row["estabelecimento"],
                "Produto": row["produto"],
                "Quantidade": row["quantidade"],
                "Unidade": row["unidade"],
                "Valor_Total": row["valor_total"],
                "Desconto": row["desconto"],
                "Lida_em": row["lida_em"],
            }
            for row in rows
        ]

    def list_notes(self, user_id):
        return self._batch([(
            "SELECT id, chave_acesso, estabelecimento, valor_total, quantidade_itens, lida_em, sessao_encerrada_em "
            "FROM nfce_notas_lidas WHERE usuario_id = ? ORDER BY lida_em DESC, id DESC",
            [user_id],
        )])[0]

    def close_session(self, user_id):
        """'Nova sessao': as notas saem da tela, mas continuam guardadas no historico."""
        self._batch([(
            "UPDATE nfce_notas_lidas SET sessao_encerrada_em = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') "
            "WHERE usuario_id = ? AND sessao_encerrada_em IS NULL",
            [user_id],
        )])

    def delete_all(self, user_id):
        self._batch([
            ("DELETE FROM nfce_itens_das_notas WHERE usuario_id = ?", [user_id]),
            ("DELETE FROM nfce_notas_lidas WHERE usuario_id = ?", [user_id]),
        ])
