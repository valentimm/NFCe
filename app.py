"""
NFCe Web Reader - Backend Flask
Aplicação web para ler e processar notas fiscais NFCe
"""

from flask import Flask, render_template, request, jsonify, send_file
from io import BytesIO
import os
import sys
import csv
import json
from datetime import datetime
import subprocess
import logging
import re
import threading
from urllib.parse import urlparse

from nfce_web.exporters import build_pdf, build_xlsx
from nfce_web.reports import build_report

# Configurar logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))

app = Flask(__name__)
# Em producao defina SECRET_KEY no ambiente; o valor abaixo e so para uso local.
app.config['SECRET_KEY'] = os.environ.get('SECRET_KEY', 'nfce-reader-dev-key')

# Caminho do arquivo CSV. Por padrao fica na raiz do projeto; defina NFCE_DATA_DIR
# (ex.: o ponto de montagem de um volume persistente) para guardar em outro lugar.
DATA_DIR = os.path.abspath(os.environ.get("NFCE_DATA_DIR") or BASE_DIR)
os.makedirs(DATA_DIR, exist_ok=True)
CSV_FILE = os.path.join(DATA_DIR, "nfc_data.csv")
SPIDER_DIR = os.path.join(BASE_DIR, "nfceReader")
# Chaves das notas ja lidas na sessao, para nao somar a mesma NFC-e duas vezes.
PROCESSED_FILE = os.path.join(DATA_DIR, "nfc_processed.json")
_processed_lock = threading.Lock()
CSV_HEADERS = ["Estabelecimento", "Produto", "Quantidade", "Unidade", "Valor_Total", "Desconto"]

LEGACY_FIELD_MAP = {
    "local": "Estabelecimento",
    "name": "Produto",
    "quantidade": "Quantidade",
    "unidade": "Unidade",
    "valor": "Valor_Total",
    "desconto": "Desconto",
}

def init_csv():
    """Inicializa o arquivo CSV se não existir"""
    if not os.path.exists(CSV_FILE):
        with open(CSV_FILE, mode="w", newline="", encoding="utf-8-sig") as f:
            writer = csv.writer(f, delimiter=';')
            writer.writerow(CSV_HEADERS)
        logger.info("CSV inicializado com sucesso")

def normalize_row(row):
    """Normaliza linhas antigas e novas para o formato usado pela interface."""
    normalized = {header: row.get(header, "") for header in CSV_HEADERS}

    for legacy_key, current_key in LEGACY_FIELD_MAP.items():
        if not normalized[current_key] and row.get(legacy_key):
            normalized[current_key] = row.get(legacy_key, "")

    return normalized

def read_csv_data():
    """Le os dados do CSV, aceitando arquivos gerados por versoes antigas."""
    if not os.path.exists(CSV_FILE):
        return []

    data = []
    with open(CSV_FILE, mode="r", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f, delimiter=';')
        for row in reader:
            data.append(normalize_row(row))

    return data

def get_note_key(url):
    """Chave de acesso (44 digitos) da NFC-e; se nao houver, usa a propria URL."""
    match = re.search(r"\d{44}", url)
    return match.group(0) if match else url.strip()

def load_processed_keys():
    if not os.path.exists(PROCESSED_FILE):
        return set()
    try:
        with open(PROCESSED_FILE, encoding="utf-8") as f:
            return set(json.load(f))
    except (OSError, ValueError):
        return set()

def save_processed_keys(keys):
    with open(PROCESSED_FILE, "w", encoding="utf-8") as f:
        json.dump(sorted(keys), f)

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

def run_spider(url):
    """Executa o spider Scrapy via subprocess"""
    try:
        # Executar Scrapy como subprocess
        result = subprocess.run(
            [sys.executable, "-m", "scrapy", "crawl", "nfcedata", "-a", f"url={url}"],
            cwd=SPIDER_DIR,
            env={**os.environ, "NFCE_CSV_FILE": CSV_FILE},
            capture_output=True,
            text=True,
            timeout=30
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
def index():
    """Página principal"""
    return render_template('index.html')

@app.route('/api/process', methods=['POST'])
def process_nfce():
    """Processa uma URL de NFCe"""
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
        
        note_key = get_note_key(url)
        if note_key in load_processed_keys():
            return jsonify({
                "success": False,
                "duplicate": True,
                "message": "Esta NFC-e já foi adicionada nesta sessão."
            }), 409

        # Inicializar CSV se necessário
        init_csv()
        rows_before = len(read_csv_data())
        
        # Executar o spider
        result = run_spider(url)
        
        if result["success"]:
            new_rows = read_csv_data()[rows_before:]
            if not new_rows:
                # O portal respondeu, mas nenhum produto foi encontrado (pagina de erro,
                # nota ainda nao disponivel ou layout diferente do esperado).
                return jsonify({
                    "success": False,
                    "message": "A página da NFCe abriu, mas nenhum produto foi encontrado. "
                               "Confira se a nota já está disponível no portal e tente novamente.",
                    "items_added": 0
                }), 422

            with _processed_lock:
                keys = load_processed_keys()
                keys.add(note_key)
                save_processed_keys(keys)

            new_report = build_report(new_rows)
            return jsonify({
                "success": True,
                "message": "NFCe processada com sucesso!",
                "items_added": len(new_rows),
                "store": new_report["stores"][0]["name"] if new_report["stores"] else "",
                "total": new_report["totals"]["value"],
            })
        else:
            return jsonify({
                "success": False,
                "message": result["message"]
            }), 500
            
    except Exception as e:
        logger.error(f"Erro no endpoint /api/process: {str(e)}")
        return jsonify({
            "success": False, 
            "message": f"Erro interno: {str(e)}"
        }), 500

@app.route('/api/data', methods=['GET'])
def get_data():
    """Retorna os dados do CSV"""
    try:
        data = read_csv_data()
        return jsonify({"success": True, "data": data})
    except Exception as e:
        logger.error(f"Erro ao ler dados: {str(e)}")
        return jsonify({"success": False, "message": str(e)}), 500

EXPORT_FORMATS = {
    "xlsx": ("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", build_xlsx),
    "pdf": ("application/pdf", build_pdf),
}

@app.route('/api/download', methods=['GET'])
@app.route('/api/download/<fmt>', methods=['GET'])
def download_csv(fmt=None):
    """Download da sessao em CSV (padrao), Excel (.xlsx) ou PDF"""
    try:
        fmt = (fmt or request.args.get('format') or 'csv').lower()
        if fmt not in {'csv', *EXPORT_FORMATS}:
            return jsonify({"success": False, "message": "Formato inválido. Use csv, xlsx ou pdf."}), 400

        data = read_csv_data() if os.path.exists(CSV_FILE) else []
        if not data:
            return jsonify({"success": False, "message": "Nenhum dado disponível"}), 404

        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        if fmt in EXPORT_FORMATS:
            mimetype, builder = EXPORT_FORMATS[fmt]
            return send_file(
                BytesIO(builder(data)),
                mimetype=mimetype,
                as_attachment=True,
                download_name=f'nfce_data_{stamp}.{fmt}'
            )
        
        return send_file(
            CSV_FILE,
            mimetype='text/csv',
            as_attachment=True,
            download_name=f'nfce_data_{stamp}.csv'
        )
    except Exception as e:
        logger.error(f"Erro ao fazer download: {str(e)}")
        return jsonify({"success": False, "message": str(e)}), 500

@app.route('/api/clear', methods=['POST'])
def clear_data():
    """Limpa todos os dados do CSV"""
    try:
        if os.path.exists(CSV_FILE):
            os.remove(CSV_FILE)
        if os.path.exists(PROCESSED_FILE):
            os.remove(PROCESSED_FILE)
        init_csv()
        return jsonify({"success": True, "message": "Dados limpos com sucesso"})
    except Exception as e:
        logger.error(f"Erro ao limpar dados: {str(e)}")
        return jsonify({"success": False, "message": str(e)}), 500

@app.route('/api/report', methods=['GET'])
def get_report():
    """Relatorio para os graficos: por estabelecimento e produtos mais relevantes"""
    try:
        top_n = min(max(request.args.get('top', 8, type=int), 1), 50)
        return jsonify({"success": True, "report": build_report(read_csv_data(), top_n=top_n)})
    except Exception as e:
        logger.error(f"Erro ao montar relatório: {str(e)}")
        return jsonify({"success": False, "message": str(e)}), 500

@app.route('/api/stats', methods=['GET'])
def get_stats():
    """Retorna estatísticas dos dados"""
    try:
        report = build_report(read_csv_data())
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
    init_csv()
    port = int(os.environ.get('PORT', 5000))
    print("\n" + "="*60)
    print("🚀 NFCe Web Reader - Servidor iniciado!")
    print("="*60)
    print(f"📱 Acesse: http://localhost:{port}")
    print("💡 Pressione Ctrl+C para parar o servidor")
    print("="*60 + "\n")
    app.run(debug=os.environ.get('FLASK_ENV') != 'production', host='0.0.0.0', port=port)
