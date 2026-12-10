"""Testes com dados FICTICIOS (nenhuma nota real)."""
import os
import sys
import unittest
from io import BytesIO

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from openpyxl import load_workbook  # noqa: E402

from nfce_web.exporters import build_pdf, build_xlsx  # noqa: E402
from nfce_web.reports import build_report, format_brl, parse_br_number  # noqa: E402

ROWS = [
    {"Estabelecimento": "Loja Teste A", "Produto": "ARROZ 5KG", "Quantidade": "1", "Unidade": "UN", "Valor_Total": "27,90", "Desconto": ""},
    {"Estabelecimento": "Loja Teste A", "Produto": "LEITE 1L", "Quantidade": "6", "Unidade": "UN", "Valor_Total": "1.035,94", "Desconto": "-3,00"},
    {"Estabelecimento": "Loja Teste B", "Produto": "leite 1l", "Quantidade": "2", "Unidade": "UN", "Valor_Total": "11,98", "Desconto": ""},
    {"Estabelecimento": "", "Produto": "BANANA", "Quantidade": "1,235", "Unidade": "KG", "Valor_Total": "8,63", "Desconto": ""},
]


class ReportTests(unittest.TestCase):
    def test_parse_br_number(self):
        self.assertEqual(parse_br_number("1.234,56"), 1234.56)
        self.assertEqual(parse_br_number("-3,00"), -3.0)
        self.assertEqual(parse_br_number("1,235"), 1.235)
        self.assertEqual(parse_br_number(""), 0.0)
        self.assertEqual(parse_br_number("abc"), 0.0)

    def test_build_report(self):
        report = build_report(ROWS)
        self.assertEqual(report["totals"]["items"], 4)
        self.assertAlmostEqual(report["totals"]["value"], 1084.45)
        self.assertAlmostEqual(report["totals"]["discount"], 3.0)
        self.assertEqual(report["totals"]["stores"], 3)
        self.assertEqual(report["stores"][0]["name"], "Loja Teste A")
        leite = next(p for p in report["top_products"] if p["name"].upper() == "LEITE 1L")
        self.assertEqual(leite["occurrences"], 2)
        self.assertEqual(leite["quantity"], 8.0)
        self.assertFalse(report["has_dates"])

    def test_empty(self):
        report = build_report([])
        self.assertEqual(report["totals"]["items"], 0)
        self.assertTrue(build_pdf([]).startswith(b"%PDF"))

    def test_format_brl(self):
        self.assertEqual(format_brl(1234.5), "R$ 1.234,50")

    def test_xlsx(self):
        workbook = load_workbook(BytesIO(build_xlsx(ROWS)))
        self.assertEqual(workbook.sheetnames, ["Resumo", "Itens", "Por estabelecimento", "Top produtos"])
        self.assertEqual(workbook["Itens"]["E3"].value, 1035.94)

    def test_pdf(self):
        self.assertTrue(build_pdf(ROWS).startswith(b"%PDF"))


if __name__ == "__main__":
    unittest.main()
