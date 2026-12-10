"""
Importa um nfc_data.csv antigo (separador ;) para a conta de uma pessoa.

Uso (SQLite local/Railway):
    python -m nfce_web.importar_csv nfc_data.csv voce@exemplo.com

Como o CSV antigo nao guarda a chave de cada nota, cada estabelecimento vira uma
"nota importada" com chave ficticia (importado-csv-...). A conta precisa existir.
Para importar no D1, rode com NFCE_DB_BACKEND=d1 e NFCE_D1_PROXY_URL apontando
para o proxy local (cloudflare/scripts/d1-proxy-local.mjs) ou faca pelo app.
"""
import argparse
import hashlib
import os
import sys

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, BASE_DIR)

from nfce_web.reports import build_report  # noqa: E402
from nfce_web.storage import NotesRepository, create_backend  # noqa: E402


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("csv")
    parser.add_argument("email")
    args = parser.parse_args(argv)

    import app as nfce_app  # reaproveita a leitura de CSV antigo (com cabecalho ou nao)

    with open(args.csv, encoding="utf-8-sig") as f:
        first = f.readline()
    rows = nfce_app.read_spider_csv(args.csv)
    if first.startswith("Estabelecimento") or first.startswith("local"):
        rows = rows[1:]

    data_dir = os.path.abspath(os.environ.get("NFCE_DATA_DIR") or BASE_DIR)
    repo = NotesRepository(create_backend(data_dir))
    user = repo.get_user_by_email(args.email)
    if not user:
        print(f"Conta {args.email} nao existe. Crie a conta no app primeiro.")
        return 1

    by_store = {}
    for row in rows:
        by_store.setdefault(row.get("Estabelecimento") or "Nao identificado", []).append(row)
    for store, store_rows in by_store.items():
        digest = hashlib.sha1(f"{args.csv}|{store}".encode()).hexdigest()[:16]
        key = f"importado-csv-{digest}"
        if repo.find_note(user["id"], key):
            print(f"Ja importado: {store}")
            continue
        total = build_report(store_rows)["totals"]["value"]
        repo.save_note(user["id"], key, f"importado de {os.path.basename(args.csv)}", store_rows, store, total)
        print(f"Importado: {store} ({len(store_rows)} itens)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
