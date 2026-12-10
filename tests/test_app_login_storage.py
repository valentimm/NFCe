"""Testes do login e das notas por usuario, com dados FICTICIOS e SQLite temporario."""
import json
import os
import sqlite3
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

_TMP = tempfile.mkdtemp(prefix="nfce_test_")
os.environ["NFCE_DATA_DIR"] = _TMP
os.environ["NFCE_DB_BACKEND"] = "sqlite"
os.environ.pop("GOOGLE_CLIENT_ID", None)
os.environ.pop("GOOGLE_CLIENT_SECRET", None)

import app as nfce_app  # noqa: E402
from nfce_web.storage import D1Backend, IntegrityError, NotesRepository  # noqa: E402

CHAVE_A = "4" * 44
CHAVE_B = "1" * 44
URL_A = f"https://www.fazenda.pr.gov.br/nfce/qrcode?p={CHAVE_A}|2|1|1|ABC"
URL_B = f"https://www.fazenda.pr.gov.br/nfce/qrcode?p={CHAVE_B}|2|1|1|ABC"
ROWS = [
    {"Estabelecimento": "Mercado Ficticio", "Produto": "ARROZ 5KG", "Quantidade": "1", "Unidade": "UN", "Valor_Total": "27,90", "Desconto": ""},
    {"Estabelecimento": "Mercado Ficticio", "Produto": "LEITE 1L", "Quantidade": "6", "Unidade": "UN", "Valor_Total": "35,94", "Desconto": "-3,00"},
]


def fake_scrape(url):
    return {"success": True, "message": "ok"}, [dict(r) for r in ROWS]


class AppTests(unittest.TestCase):
    def setUp(self):
        nfce_app.app.config["TESTING"] = True
        self.client = nfce_app.app.test_client()

    def signup(self, client, email, senha="senha-ficticia-123"):
        return client.post("/login", data={"modo": "criar", "email": email, "senha": senha, "nome": "Teste"})

    def test_requires_login(self):
        resp = self.client.get("/")
        self.assertEqual(resp.status_code, 302)
        self.assertIn("/login", resp.headers["Location"])
        resp = self.client.get("/api/data")
        self.assertEqual(resp.status_code, 401)
        self.assertTrue(resp.get_json()["login_required"])
        self.assertEqual(self.client.get("/healthz").status_code, 200)

    def test_login_page_without_google(self):
        html = self.client.get("/login").get_data(as_text=True)
        self.assertIn("Entrar", html)
        self.assertNotIn("Entrar com Google", html)

    def test_signup_login_logout(self):
        resp = self.signup(self.client, "ana@exemplo.com")
        self.assertEqual(resp.status_code, 302)
        self.assertEqual(self.client.get("/").status_code, 200)
        self.client.post("/logout")
        self.assertEqual(self.client.get("/").status_code, 302)
        wrong = self.client.post("/login", data={"email": "ana@exemplo.com", "senha": "errada-123"})
        self.assertIn("incorretos", wrong.get_data(as_text=True))
        ok = self.client.post("/login", data={"email": "ana@exemplo.com", "senha": "senha-ficticia-123"})
        self.assertEqual(ok.status_code, 302)
        self.assertEqual(self.client.get("/api/me").get_json()["user"]["email"], "ana@exemplo.com")

    def test_short_password_and_duplicate_account(self):
        resp = self.signup(self.client, "curta@exemplo.com", senha="123")
        self.assertIn("pelo menos", resp.get_data(as_text=True))
        self.signup(self.client, "dup@exemplo.com")
        other = nfce_app.app.test_client()
        resp = self.signup(other, "dup@exemplo.com")
        self.assertIn("Já existe", resp.get_data(as_text=True))

    def test_allowlist(self):
        with mock.patch.dict(os.environ, {"NFCE_EMAILS_PERMITIDOS": "permitido@exemplo.com"}):
            resp = self.signup(nfce_app.app.test_client(), "outro@exemplo.com")
            self.assertIn("não tem acesso", resp.get_data(as_text=True))
            resp = self.signup(nfce_app.app.test_client(), "permitido@exemplo.com")
            self.assertEqual(resp.status_code, 302)

    def test_notes_are_per_user(self):
        bia = nfce_app.app.test_client()
        caio = nfce_app.app.test_client()
        self.signup(bia, "bia@exemplo.com")
        self.signup(caio, "caio@exemplo.com")

        with mock.patch.object(nfce_app, "scrape_note", side_effect=fake_scrape):
            resp = bia.post("/api/process", json={"url": URL_A})
            self.assertEqual(resp.status_code, 200, resp.get_json())
            body = resp.get_json()
            self.assertEqual(body["items_added"], 2)
            self.assertEqual(body["store"], "Mercado Ficticio")
            self.assertAlmostEqual(body["total"], 63.84)

            # Mesma nota de novo para a mesma pessoa: duplicada.
            dup = bia.post("/api/process", json={"url": URL_A})
            self.assertEqual(dup.status_code, 409)
            # A mesma nota para outra pessoa entra normalmente.
            self.assertEqual(caio.post("/api/process", json={"url": URL_A}).status_code, 200)

        self.assertEqual(len(bia.get("/api/data").get_json()["data"]), 2)
        self.assertEqual(len(caio.get("/api/data").get_json()["data"]), 2)
        self.assertEqual(bia.get("/api/stats").get_json()["stats"]["total_items"], 2)

        csv_resp = bia.get("/api/download/csv")
        self.assertEqual(csv_resp.status_code, 200)
        text = csv_resp.get_data().decode("utf-8-sig")
        self.assertIn("ARROZ 5KG", text)
        self.assertEqual(bia.get("/api/download/xlsx").status_code, 200)
        self.assertTrue(bia.get("/api/download/pdf").get_data().startswith(b"%PDF"))

        # Nova sessao: some da tela, fica no historico.
        self.assertTrue(bia.post("/api/session/new").get_json()["success"])
        self.assertEqual(bia.get("/api/data").get_json()["data"], [])
        self.assertEqual(len(bia.get("/api/data?escopo=todas").get_json()["data"]), 2)
        notas = bia.get("/api/notas").get_json()["notas"]
        self.assertEqual(len(notas), 1)
        self.assertIsNotNone(notas[0]["sessao_encerrada_em"])
        with mock.patch.object(nfce_app, "scrape_note", side_effect=fake_scrape):
            dup = bia.post("/api/process", json={"url": URL_A})
            self.assertEqual(dup.status_code, 409)
            self.assertIn("histórico", dup.get_json()["message"])

        # Limpar tudo apaga so as notas de quem pediu.
        bia.post("/api/clear")
        self.assertEqual(bia.get("/api/notas").get_json()["notas"], [])
        self.assertEqual(len(caio.get("/api/data").get_json()["data"]), 2)

    def test_spider_failure_and_empty_page(self):
        self.signup(self.client, "erro@exemplo.com")
        with mock.patch.object(nfce_app, "scrape_note", return_value=({"success": False, "message": "falhou"}, [])):
            self.assertEqual(self.client.post("/api/process", json={"url": URL_B}).status_code, 500)
        with mock.patch.object(nfce_app, "scrape_note", return_value=({"success": True, "message": "ok"}, [])):
            self.assertEqual(self.client.post("/api/process", json={"url": URL_B}).status_code, 422)
        # Nada foi gravado, entao a nota pode ser tentada de novo.
        self.assertEqual(self.client.get("/api/notas").get_json()["notas"], [])

    def test_invalid_url(self):
        self.signup(self.client, "url@exemplo.com")
        self.assertEqual(self.client.post("/api/process", json={"url": "https://exemplo.com"}).status_code, 400)

    def test_read_spider_csv(self):
        path = os.path.join(_TMP, "spider.csv")
        with open(path, "w", encoding="utf-8-sig") as f:
            f.write("Loja;PRODUTO X;2;UN;10,00;-1,00\n")
        rows = nfce_app.read_spider_csv(path)
        self.assertEqual(rows[0]["Produto"], "PRODUTO X")
        self.assertEqual(rows[0]["Desconto"], "-1,00")


class FakeWorkerD1(BaseHTTPRequestHandler):
    """Imita o handler do Worker (cloudflare/src/index.ts) usando SQLite em memoria."""

    conn = None
    lock = threading.Lock()

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        results, error = [], None
        with self.lock:
            try:
                cur = self.conn.cursor()
                cur.execute("BEGIN")
                for st in body["statements"]:
                    cur.execute(st["sql"], st.get("params", []))
                    cols = [d[0] for d in cur.description or []]
                    results.append({"rows": [dict(zip(cols, r)) for r in cur.fetchall()], "meta": {}})
                cur.execute("COMMIT")
            except sqlite3.Error as exc:
                self.conn.rollback()
                error = str(exc)
        payload = json.dumps({"error": error} if error else {"results": results}).encode()
        self.send_response(400 if error else 200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args):
        pass


class D1ProtocolTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        FakeWorkerD1.conn = sqlite3.connect(":memory:", check_same_thread=False, isolation_level=None)
        cls.server = HTTPServer(("127.0.0.1", 0), FakeWorkerD1)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{cls.server.server_port}/query"
        cls.repo = NotesRepository(D1Backend(url))

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def test_roundtrip(self):
        user = self.repo.create_user("d1@exemplo.com", "D1")
        self.repo.save_note(user["id"], CHAVE_A, URL_A, ROWS, "Mercado Ficticio", 63.84)
        items = self.repo.list_items(user["id"])
        self.assertEqual([i["Produto"] for i in items], ["ARROZ 5KG", "LEITE 1L"])
        with self.assertRaises(IntegrityError):
            self.repo.save_note(user["id"], CHAVE_A, URL_A, ROWS, "Mercado Ficticio", 63.84)
        # A falha nao deixou itens soltos (batch atomico).
        self.assertEqual(len(self.repo.list_items(user["id"], only_current_session=False)), 2)
        self.repo.delete_all(user["id"])
        self.assertEqual(self.repo.list_notes(user["id"]), [])


if __name__ == "__main__":
    unittest.main()
