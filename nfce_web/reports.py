"""
Relatorios de gastos calculados a partir das linhas do CSV da sessao.

Usa somente os campos que o spider realmente grava:
Estabelecimento, Produto, Quantidade, Unidade, Valor_Total e Desconto.
O CSV nao guarda data de emissao, entao nao ha relatorio ao longo do tempo.
"""

from collections import OrderedDict

NOT_IDENTIFIED = "Não identificado"


def parse_br_number(value):
    """Converte numeros no formato brasileiro ("1.234,56", "-3,50") para float."""
    if value is None:
        return 0.0

    text = str(value).strip().replace("R$", "").replace(" ", "")
    if not text:
        return 0.0

    negative = text.startswith("-")
    text = text.lstrip("-+")

    if "," in text:
        text = text.replace(".", "").replace(",", ".")

    try:
        number = float(text)
    except ValueError:
        return 0.0

    return -number if negative else number


def _clean(text, fallback=""):
    value = (text or "").strip()
    return value or fallback


def enrich_rows(rows):
    """Adiciona valores numericos a cada linha, sem alterar os campos originais."""
    enriched = []
    for row in rows:
        enriched.append({
            **row,
            "valor": round(parse_br_number(row.get("Valor_Total")), 2),
            # O desconto e gravado com sinal negativo; guardamos o valor absoluto.
            "desconto": round(abs(parse_br_number(row.get("Desconto"))), 2),
            "quantidade": parse_br_number(row.get("Quantidade")),
        })
    return enriched


def build_report(rows, top_n=10):
    """Monta totais, ranking por estabelecimento e ranking de produtos."""
    items = enrich_rows(rows)

    total_value = round(sum(item["valor"] for item in items), 2)
    total_discount = round(sum(item["desconto"] for item in items), 2)

    stores = OrderedDict()
    products = OrderedDict()

    for item in items:
        store_name = _clean(item.get("Estabelecimento"), NOT_IDENTIFIED)
        if store_name.lower() in {"nao identificado", "não identificado"}:
            store_name = NOT_IDENTIFIED

        store = stores.setdefault(store_name, {
            "name": store_name, "items": 0, "total": 0.0, "discount": 0.0,
        })
        store["items"] += 1
        store["total"] += item["valor"]
        store["discount"] += item["desconto"]

        product_name = _clean(item.get("Produto"), "Produto sem nome")
        unit = _clean(item.get("Unidade")).upper()
        key = product_name.upper()
        product = products.setdefault(key, {
            "name": product_name, "occurrences": 0, "total": 0.0,
            "discount": 0.0, "quantity": 0.0, "units": set(), "stores": set(),
        })
        product["occurrences"] += 1
        product["total"] += item["valor"]
        product["discount"] += item["desconto"]
        product["quantity"] += item["quantidade"]
        if unit:
            product["units"].add(unit)
        product["stores"].add(store_name)

    store_list = []
    for store in stores.values():
        store_list.append({
            "name": store["name"],
            "count": store["items"],  # compatibilidade com /api/stats
            "items": store["items"],
            "total": round(store["total"], 2),
            "discount": round(store["discount"], 2),
            "share": round(store["total"] / total_value * 100, 1) if total_value else 0.0,
        })
    store_list.sort(key=lambda s: (s["total"], s["items"]), reverse=True)

    product_list = []
    for product in products.values():
        units = sorted(product["units"])
        product_list.append({
            "name": product["name"],
            "occurrences": product["occurrences"],
            "total": round(product["total"], 2),
            "discount": round(product["discount"], 2),
            # Quantidade so faz sentido somada quando a unidade e unica.
            "quantity": round(product["quantity"], 3) if len(units) <= 1 else None,
            "unit": units[0] if len(units) == 1 else ("" if not units else "variada"),
            "stores": len(product["stores"]),
        })

    top_by_value = sorted(product_list, key=lambda p: p["total"], reverse=True)[:top_n]
    top_by_frequency = sorted(
        product_list, key=lambda p: (p["occurrences"], p["total"]), reverse=True
    )[:top_n]

    items_with_discount = sum(1 for item in items if item["desconto"] > 0)

    return {
        "totals": {
            "items": len(items),
            "value": total_value,
            "discount": total_discount,
            "stores": len(store_list),
            "products": len(product_list),
            "items_with_discount": items_with_discount,
            "average_item": round(total_value / len(items), 2) if items else 0.0,
        },
        "stores": store_list,
        "top_products": top_by_value,
        "frequent_products": top_by_frequency,
        "has_dates": False,
    }


def format_brl(value):
    """Formata numero como moeda brasileira (R$ 1.234,56)."""
    sign = "-" if value < 0 else ""
    integer, _, cents = f"{abs(value):,.2f}".partition(".")
    return f"{sign}R$ {integer.replace(',', '.')},{cents}"
