"""
NFCe Web Reader - Backend Flask
Aplicação web para ler e processar notas fiscais NFCe
"""

from flask import Flask, render_template, request, jsonify, send_file, g
from io import BytesIO, StringIO
import os
import sys
import csv
import tempfile
from datetime import datetime, timedelta
import subprocess
import logging
import re
from urllib.parse import urlparse

from werkzeug.middleware.proxy_fix import ProxyFix

from nfce_web import auth
from nfce_web.exporters import build_pdf, build_xlsx
from nfce_web.reports import build_report
from nfce_web.storage import IntegrityError, NotesRepository, create_backend

# Configurar logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
IS_PRODUCTION = os.environ.get('FLASK_ENV') == 'production'

app = Flask(__name__)
# Em producao defina SECRET_KEY no ambiente; o valor abaixo e so para uso local.
app.config['SECRET_KEY'] = os.environ.get('SECRET_KEY', 'nfce-reader-dev-key')
if IS_PRODUCTION and app.config['SECRET_KEY'] == 'nfce-reader-dev-key':
    logger.warning("SECRET_KEY nao definida: os logins nao estao protegidos. Defina SECRET_KEY.")
app.config.update(
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE='Lax',
    SESSION_COOKIE_SECURE=IS_PRODUCTION,
    PERMANENT_SESSION_LIFETIME=timedelta(days=30),
)
# Railway e o Worker da Cloudflare ficam na frente do app e repassam X-Forwarded-*.
app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)

# Pasta de dados locais (SQLite). No Cloudflare Container o banco e o D1.
DATA_DIR = os.path.abspath(os.environ.get("NFCE_DATA_DIR") or BASE_DIR)
os.makedirs(DATA_DIR, exist_ok=True)
SPIDER_DIR = os.path.join(BASE_DIR, "nfceReader")
CSV_HEADERS = ["Estabelecimento", "Produto", "Quantidade", "Unidade", "Valor_Total", "Desconto"]

repo = NotesRepository(create_backend(DATA_DIR))
app.config['NFCE_REPO'] = repo
app.register_blueprint(auth.bp)
app.before_request(auth.load_current_user)


def read_spider_csv(path):
    """Le o CSV temporario gravado pelo spider (sem cabecalho, separador ;)."""
    if not os.path.exists(path):
        return []
    with open(path, mode="r", encoding="utf-8-sig") as f:
        return [dict(zip(CSV_HEADERS, row)) for row in csv.reader(f, delimiter=';') if any(row)]


def get_note_key(url):
    """Chave de acesso (44 digitos) da NFC-e; se nao houver, usa a propria URL."""
    match = re.search(r"\d{44}", url)
    return match.group(0) if match else url.strip()

def is_valid_nfce_url(url):
    """Valida URLs de QR Code NFCe sem restringir a um unico estado."""
    parsed = urlparse(url)

    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        return False

    normalized = url.lower()
    nfce_tokens = ("nfce", "nfc-e", "nfe", "chavenfe", "chaveacesso")
    government_tokens = ("fazenda", "sefaz", "receita", "nfe.fazenda.gov.br")

    return any(token in normalized for token in nfce_tokens) and any(
        token in normalized for token in government_tokens
    )

def run_spider(url, output_file):
    """Executa o spider Scrapy via subprocess; os itens vao para output_file (CSV)."""
    try:
        # Executar Scrapy como subprocess
        result = subprocess.run(
            [sys.executable, "-m", "scrapy", "crawl", "nfcedata", "-a", f"url={url}"],
            cwd=SPIDER_DIR,
            env={**os.environ, "NFCE_CSV_FILE": output_file},
            capture_output=True,
            text=True,
            timeout=int(os.environ.get("PROCESS_TIMEOUT", 30))
        )
        
        if result.returncode == 0:
            return {"success": True, "message": "NFCe processada com sucesso"}
        else:
            # O stderr completo vai para o log; o usuario recebe so a ultima linha.
            logger.error("Spider falhou (código %s): %s", result.returncode, result.stderr)
            last_line = next((line for line in reversed(result.stderr.strip().splitlines()) if line.strip()), "")
            detail = f" ({last_line[:200]})" if last_line else ""
            return {"success": False, "message": f"Não foi possível ler a NFCe no portal da Sefaz{detail}"}
            
    except subprocess.TimeoutExpired:
        return {"success": False, "message": "Timeout ao processar NFCe"}
    except Exception as e:
        logger.error(f"Erro ao processar NFCe: {str(e)}")
        return {"success": False, "message": str(e)}

@app.route('/')
@auth.login_required
def index():
    """Página principal"""
    return render_template('index.html', user=g.user)

@app.route('/healthz')
def healthz():
    return jsonify({"ok": True, "backend": repo.backend.name})

def scrape_note(url):
    """Roda o spider num arquivo temporario e devolve (resultado, linhas)."""
    fd, tmp_path = tempfile.mkstemp(prefix="nfce_", suffix=".csv")
    os.close(fd)
    os.remove(tmp_path)  # o feed do Scrapy cria o arquivo
    try:
        result = run_spider(url, tmp_path)
        rows = read_spider_csv(tmp_path) if result["success"] else []
        return result, rows
    finally:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)

def _duplicate_response(existing):
    when = (existing.get("lida_em") or "")[:10]
    if existing.get("sessao_encerrada_em"):
        message = f"Esta NFC-e já foi lida antes ({when}) e está no seu histórico."
    else:
        message = "Esta NFC-e já foi adicionada nesta sessão."
    return jsonify({"success": False, "duplicate": True, "message": message}), 409

@app.route('/api/process', methods=['POST'])
@auth.login_required
def process_nfce():
    """Processa uma URL de NFCe e grava a nota para o usuario logado"""
    try:
        data = request.get_json(silent=True) or {}
        url = data.get('url', '').strip()
        
        if not url:
            return jsonify({"success": False, "message": "URL não fornecida"}), 400
        
        # Validar URL de NFCe sem limitar a um portal estadual especifico.
        if not is_valid_nfce_url(url):
            return jsonify({
                "success": False, 
                "message": "URL inválida. Certifique-se de que é uma URL de NFCe"
            }), 400
        
        user_id = g.user["id"]
        note_key = get_note_key(url)
        existing = repo.find_note(user_id, note_key)
        if existing:
            return _duplicate_response(existing)

        result, new_rows = scrape_note(url)
        if not result["success"]:
            return jsonify({"success": False, "message": result["message"]}), 500

        if not new_rows:
            # O portal respondeu, mas nenhum produto foi encontrado (pagina de erro,
            # nota ainda nao disponivel ou layout diferente do esperado).
            return jsonify({
                "success": False,
                "message": "A página da NFCe abriu, mas nenhum produto foi encontrado. "
                           "Confira se a nota já está disponível no portal e tente novamente.",
                "items_added": 0
            }), 422

        new_report = build_report(new_rows)
        store = new_report["stores"][0]["name"] if new_report["stores"] else ""
        try:
            repo.save_note(user_id, note_key, url, new_rows, store, new_report["totals"]["value"])
        except IntegrityError:
            # Outra aba ou aparelho gravou a mesma nota enquanto o spider rodava.
            return _duplicate_response(repo.find_note(user_id, note_key) or {})

        return jsonify({
            "success": True,
            "message": "NFCe processada com sucesso!",
            "items_added": len(new_rows),
            "store": store,
            "total": new_report["totals"]["value"],
        })
            
    except Exception as e:
        logger.exception("Erro no endpoint /api/process")
        return jsonify({
            "success": False, 
            "message": f"Erro interno: {str(e)}"
        }), 500

def current_rows():
    """Itens da sessao atual do usuario logado (?escopo=todas inclui o historico)."""
    only_current = request.args.get('escopo') != 'todas'
    return repo.list_items(g.user["id"], only_current_session=only_current)

@app.route('/api/me', methods=['GET'])
@auth.login_required
def get_me():
    return jsonify({"success": True, "user": {"email": g.user["email"], "nome": g.user["nome"]}})

@app.route('/api/data', methods=['GET'])
@auth.login_required
def get_data():
    """Retorna os itens do usuario logado"""
    try:
        return jsonify({"success": True, "data": current_rows()})
    except Exception as e:
        logger.error(f"Erro ao ler dados: {str(e)}")
        return jsonify({"success": False, "message": str(e)}), 500

@app.route('/api/notas', methods=['GET'])
@auth.login_required
def get_notes():
    """Todas as notas ja lidas pelo usuario (sessao atual e historico)"""
    try:
        return jsonify({"success": True, "notas": repo.list_notes(g.user["id"])})
    except Exception as e:
        logger.error(f"Erro ao listar notas: {str(e)}")
        return jsonify({"success": False, "message": str(e)}), 500

EXPORT_FORMATS = {
    "xlsx": ("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", build_xlsx),
    "pdf": ("application/pdf", build_pdf),
}

def build_csv(rows):
    buffer = StringIO()
    writer = csv.writer(buffer, delimiter=';')
    writer.writerow(CSV_HEADERS)
    for row in rows:
        writer.writerow([row.get(h, "") for h in CSV_HEADERS])
    return buffer.getvalue().encode("utf-8-sig")

@app.route('/api/download', methods=['GET'])
@app.route('/api/download/<fmt>', methods=['GET'])
@auth.login_required
def download_csv(fmt=None):
    """Download da sessao em CSV (padrao), Excel (.xlsx) ou PDF"""
    try:
        fmt = (fmt or request.args.get('format') or 'csv').lower()
        if fmt not in {'csv', *EXPORT_FORMATS}:
            return jsonify({"success": False, "message": "Formato inválido. Use csv, xlsx ou pdf."}), 400

        data = current_rows()
        if not data:
            return jsonify({"success": False, "message": "Nenhum dado disponível"}), 404

        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        if fmt in EXPORT_FORMATS:
            mimetype, builder = EXPORT_FORMATS[fmt]
            content = builder(data)
        else:
            mimetype, content = 'text/csv', build_csv(data)
        return send_file(
            BytesIO(content),
            mimetype=mimetype,
            as_attachment=True,
            download_name=f'nfce_data_{stamp}.{fmt}'
        )
    except Exception as e:
        logger.error(f"Erro ao fazer download: {str(e)}")
        return jsonify({"success": False, "message": str(e)}), 500

@app.route('/api/session/new', methods=['POST'])
@auth.login_required
def new_session():
    """Nova sessao: tira as notas da tela, mas mantem no historico"""
    try:
        repo.close_session(g.user["id"])
        return jsonify({"success": True, "message": "Nova sessão iniciada"})
    except Exception as e:
        logger.error(f"Erro ao iniciar nova sessão: {str(e)}")
        return jsonify({"success": False, "message": str(e)}), 500

@app.route('/api/clear', methods=['POST'])
@auth.login_required
def clear_data():
    """Apaga TODAS as notas do usuario logado (sessao atual e historico)"""
    try:
        repo.delete_all(g.user["id"])
        return jsonify({"success": True, "message": "Dados limpos com sucesso"})
    except Exception as e:
        logger.error(f"Erro ao limpar dados: {str(e)}")
        return jsonify({"success": False, "message": str(e)}), 500

@app.route('/api/report', methods=['GET'])
@auth.login_required
def get_report():
    """Relatorio para os graficos: por estabelecimento e produtos mais relevantes"""
    try:
        top_n = min(max(request.args.get('top', 8, type=int), 1), 50)
        return jsonify({"success": True, "report": build_report(current_rows(), top_n=top_n)})
    except Exception as e:
        logger.error(f"Erro ao montar relatório: {str(e)}")
        return jsonify({"success": False, "message": str(e)}), 500

@app.route('/api/stats', methods=['GET'])
@auth.login_required
def get_stats():
    """Retorna estatísticas dos dados"""
    try:
        report = build_report(current_rows())
        totals = report["totals"]
        stores_by_count = sorted(report["stores"], key=lambda store: store["count"], reverse=True)

        return jsonify({
            "success": True,
            "stats": {
                "total_items": totals["items"],
                "total_value": totals["value"],
                "total_discount": totals["discount"],
                "store_count": totals["stores"],
                "stores": [{"name": store["name"], "count": store["count"]} for store in stores_by_count[:5]]  # Top 5 estabelecimentos
            }
        })
    except Exception as e:
        logger.error(f"Erro ao calcular estatísticas: {str(e)}")
        return jsonify({"success": False, "message": str(e)}), 500

if __name__ == '__main__':
    port = int(os.environ.get('PORT', 5000))
    print("\n" + "="*60)
    print("🚀 NFCe Web Reader - Servidor iniciado!")
    print("="*60)
    print(f"📱 Acesse: http://localhost:{port}")
    print("💡 Pressione Ctrl+C para parar o servidor")
    print("="*60 + "\n")
    app.run(debug=os.environ.get('FLASK_ENV') != 'production', host='0.0.0.0', port=port)
