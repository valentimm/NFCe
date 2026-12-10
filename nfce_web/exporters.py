"""
Exportacao da sessao em Excel (.xlsx) e PDF.
"""

from datetime import datetime
from io import BytesIO

from fpdf import FPDF
from openpyxl import Workbook
from openpyxl.chart import BarChart, Reference
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

from .reports import build_report, enrich_rows, format_brl

BRAND = "4F46E5"
BRL_FORMAT = '"R$" #,##0.00'
HEADER_FONT = Font(bold=True, color="FFFFFF")
HEADER_FILL = PatternFill("solid", fgColor=BRAND)


def _style_header(sheet, row=1):
    for cell in sheet[row]:
        cell.font = HEADER_FONT
        cell.fill = HEADER_FILL
        cell.alignment = Alignment(vertical="center")


def _autosize(sheet, min_width=10, max_width=60):
    for column_cells in sheet.columns:
        length = max(len(str(cell.value)) if cell.value is not None else 0 for cell in column_cells)
        letter = get_column_letter(column_cells[0].column)
        sheet.column_dimensions[letter].width = max(min_width, min(max_width, length + 2))


def build_xlsx(rows, generated_at=None):
    """Gera um .xlsx com itens, resumo, gastos por estabelecimento e top produtos."""
    generated_at = generated_at or datetime.now()
    report = build_report(rows, top_n=20)
    items = enrich_rows(rows)

    workbook = Workbook()

    # Aba 1: resumo
    summary = workbook.active
    summary.title = "Resumo"
    summary["A1"] = "Relatório da sessão NFC-e"
    summary["A1"].font = Font(bold=True, size=14, color=BRAND)
    summary["A2"] = f"Gerado em {generated_at.strftime('%d/%m/%Y %H:%M')}"
    totals = report["totals"]
    summary_rows = [
        ("Produtos lidos", totals["items"], None),
        ("Total dos itens", totals["value"], BRL_FORMAT),
        ("Descontos", totals["discount"], BRL_FORMAT),
        ("Estabelecimentos", totals["stores"], None),
        ("Produtos diferentes", totals["products"], None),
        ("Valor médio por item", totals["average_item"], BRL_FORMAT),
    ]
    for index, (label, value, number_format) in enumerate(summary_rows, start=4):
        summary.cell(row=index, column=1, value=label).font = Font(bold=True)
        cell = summary.cell(row=index, column=2, value=value)
        if number_format:
            cell.number_format = number_format
    summary.column_dimensions["A"].width = 26
    summary.column_dimensions["B"].width = 18

    # Aba 2: itens (valores numericos de verdade, para somar/filtrar no Excel)
    sheet = workbook.create_sheet("Itens")
    sheet.append(["Estabelecimento", "Produto", "Quantidade", "Unidade", "Valor Total (R$)", "Desconto (R$)"])
    for item in items:
        sheet.append([
            item.get("Estabelecimento", ""),
            item.get("Produto", ""),
            item["quantidade"],
            item.get("Unidade", ""),
            item["valor"],
            item["desconto"] or None,
        ])
    _style_header(sheet)
    for row in sheet.iter_rows(min_row=2):
        row[2].number_format = "#,##0.###"
        row[4].number_format = BRL_FORMAT
        row[5].number_format = BRL_FORMAT
    last_row = sheet.max_row
    if items:
        sheet.append([])
        sheet.append(["Total", None, None, None, f"=SUM(E2:E{last_row})", f"=SUM(F2:F{last_row})"])
        total_row = sheet.max_row
        for cell in sheet[total_row]:
            cell.font = Font(bold=True)
        sheet.cell(row=total_row, column=5).number_format = BRL_FORMAT
        sheet.cell(row=total_row, column=6).number_format = BRL_FORMAT
        sheet.auto_filter.ref = f"A1:F{last_row}"
    sheet.freeze_panes = "A2"
    _autosize(sheet)

    # Aba 3: por estabelecimento + grafico
    stores_sheet = workbook.create_sheet("Por estabelecimento")
    stores_sheet.append(["Estabelecimento", "Itens", "Total (R$)", "Descontos (R$)", "% do total"])
    for store in report["stores"]:
        stores_sheet.append([store["name"], store["items"], store["total"], store["discount"], store["share"] / 100])
    _style_header(stores_sheet)
    for row in stores_sheet.iter_rows(min_row=2):
        row[2].number_format = BRL_FORMAT
        row[3].number_format = BRL_FORMAT
        row[4].number_format = "0.0%"
    _autosize(stores_sheet)
    if report["stores"]:
        chart = BarChart()
        chart.type = "bar"
        chart.title = "Gasto por estabelecimento"
        chart.y_axis.title = "R$"
        chart.legend = None
        chart.x_axis.scaling.orientation = "maxMin"  # maior gasto no topo
        count = len(report["stores"])
        chart.add_data(Reference(stores_sheet, min_col=3, min_row=1, max_row=count + 1), titles_from_data=True)
        chart.set_categories(Reference(stores_sheet, min_col=1, min_row=2, max_row=count + 1))
        chart.height = max(7, 1.2 * count)
        chart.width = 18
        stores_sheet.add_chart(chart, "G2")

    # Aba 4: top produtos + grafico
    products_sheet = workbook.create_sheet("Top produtos")
    products_sheet.append(["Produto", "Vezes comprado", "Quantidade", "Unidade", "Total (R$)", "Descontos (R$)"])
    for product in report["top_products"]:
        products_sheet.append([
            product["name"], product["occurrences"], product["quantity"], product["unit"],
            product["total"], product["discount"],
        ])
    _style_header(products_sheet)
    for row in products_sheet.iter_rows(min_row=2):
        row[2].number_format = "#,##0.###"
        row[4].number_format = BRL_FORMAT
        row[5].number_format = BRL_FORMAT
    _autosize(products_sheet)
    if report["top_products"]:
        chart = BarChart()
        chart.type = "bar"
        chart.title = "Produtos com maior gasto"
        chart.legend = None
        chart.x_axis.scaling.orientation = "maxMin"
        count = len(report["top_products"])
        chart.add_data(Reference(products_sheet, min_col=5, min_row=1, max_row=count + 1), titles_from_data=True)
        chart.set_categories(Reference(products_sheet, min_col=1, min_row=2, max_row=count + 1))
        chart.height = max(7, 0.9 * count)
        chart.width = 18
        products_sheet.add_chart(chart, "H2")

    buffer = BytesIO()
    workbook.save(buffer)
    return buffer.getvalue()


def _latin1(text):
    """As fontes padrao do PDF usam latin-1 (cobre acentos do portugues)."""
    return str(text if text is not None else "").encode("latin-1", "replace").decode("latin-1")


class _ReportPDF(FPDF):
    def __init__(self, generated_at):
        super().__init__(orientation="P", unit="mm", format="A4")
        self.generated_at = generated_at
        self.set_auto_page_break(auto=True, margin=15)
        self.set_margins(12, 12, 12)

    def header(self):
        self.set_fill_color(79, 70, 229)
        self.rect(0, 0, self.w, 4, "F")
        self.set_y(8)

    def footer(self):
        self.set_y(-11)
        self.set_font("Helvetica", size=8)
        self.set_text_color(120, 120, 120)
        stamp = self.generated_at.strftime("%d/%m/%Y %H:%M")
        self.cell(0, 5, _latin1(f"NFCe Reader · gerado em {stamp} · página {self.page_no()}/{{nb}}"), align="C")


def _section_title(pdf, text):
    pdf.ln(3)
    pdf.set_font("Helvetica", "B", 12)
    pdf.set_text_color(31, 41, 55)
    pdf.cell(0, 7, _latin1(text), new_x="LMARGIN", new_y="NEXT")
    pdf.ln(1)


def _bar_chart(pdf, entries, label_width=62, bar_area=88, max_rows=10):
    """Desenha barras horizontais simples (nome, barra, valor)."""
    entries = entries[:max_rows]
    if not entries:
        return
    maximum = max(entry[1] for entry in entries) or 1
    pdf.set_font("Helvetica", size=9)
    for name, value in entries:
        if pdf.will_page_break(7):
            pdf.add_page()
        y = pdf.get_y()
        x = pdf.l_margin
        label = name if len(name) <= 38 else name[:36] + "..."
        pdf.set_text_color(55, 65, 81)
        pdf.set_xy(x, y)
        pdf.cell(label_width, 6, _latin1(label))
        width = max(0.8, bar_area * (value / maximum))
        pdf.set_fill_color(99, 102, 241)
        pdf.rect(x + label_width, y + 1.2, width, 3.6, "F")
        pdf.set_xy(x + label_width + width + 2, y)
        pdf.set_text_color(31, 41, 55)
        pdf.cell(30, 6, _latin1(format_brl(value)))
        pdf.set_xy(x, y + 6.5)


def _table(pdf, headers, widths, rows, aligns):
    def draw_header():
        pdf.set_font("Helvetica", "B", 8.5)
        pdf.set_fill_color(79, 70, 229)
        pdf.set_text_color(255, 255, 255)
        for header, width, align in zip(headers, widths, aligns):
            pdf.cell(width, 7, _latin1(header), border=0, align=align, fill=True)
        pdf.ln()

    draw_header()
    pdf.set_font("Helvetica", size=8.5)
    for index, row in enumerate(rows):
        if pdf.will_page_break(6.5):
            pdf.add_page()
            draw_header()
            pdf.set_font("Helvetica", size=8.5)
        pdf.set_text_color(31, 41, 55)
        fill = index % 2 == 1
        pdf.set_fill_color(243, 244, 246)
        for value, width, align in zip(row, widths, aligns):
            text = _latin1(value)
            max_chars = int(width / 1.75)
            if len(text) > max_chars:
                text = text[: max_chars - 3] + "..."
            pdf.cell(width, 6.5, text, border=0, align=align, fill=fill)
        pdf.ln()


def build_pdf(rows, generated_at=None):
    """Gera um PDF com resumo, graficos de barras e a lista de itens."""
    generated_at = generated_at or datetime.now()
    report = build_report(rows, top_n=10)
    items = enrich_rows(rows)
    totals = report["totals"]

    pdf = _ReportPDF(generated_at)
    pdf.alias_nb_pages()
    pdf.add_page()

    pdf.set_font("Helvetica", "B", 18)
    pdf.set_text_color(79, 70, 229)
    pdf.cell(0, 10, _latin1("Relatório de gastos - NFC-e"), new_x="LMARGIN", new_y="NEXT")
    pdf.set_font("Helvetica", size=10)
    pdf.set_text_color(107, 114, 128)
    pdf.cell(0, 6, _latin1(f"Sessão gerada em {generated_at.strftime('%d/%m/%Y às %H:%M')}"),
             new_x="LMARGIN", new_y="NEXT")
    pdf.ln(4)

    cards = [
        ("Total dos itens", format_brl(totals["value"])),
        ("Descontos", format_brl(totals["discount"])),
        ("Produtos", str(totals["items"])),
        ("Estabelecimentos", str(totals["stores"])),
    ]
    card_width = (pdf.w - pdf.l_margin - pdf.r_margin - 9) / 4
    y = pdf.get_y()
    for index, (label, value) in enumerate(cards):
        x = pdf.l_margin + index * (card_width + 3)
        pdf.set_fill_color(238, 242, 255)
        pdf.rect(x, y, card_width, 18, "F")
        pdf.set_xy(x + 3, y + 2.5)
        pdf.set_font("Helvetica", size=8)
        pdf.set_text_color(107, 114, 128)
        pdf.cell(card_width - 6, 4, _latin1(label))
        pdf.set_xy(x + 3, y + 8)
        pdf.set_font("Helvetica", "B", 12)
        pdf.set_text_color(31, 41, 55)
        pdf.cell(card_width - 6, 7, _latin1(value))
    pdf.set_xy(pdf.l_margin, y + 22)

    if not items:
        pdf.set_font("Helvetica", size=11)
        pdf.cell(0, 8, _latin1("Nenhum item lido nesta sessão."))
        return bytes(pdf.output())

    _section_title(pdf, "Gasto por estabelecimento")
    _bar_chart(pdf, [(store["name"], store["total"]) for store in report["stores"]])

    _section_title(pdf, "Produtos com maior gasto")
    _bar_chart(pdf, [(product["name"], product["total"]) for product in report["top_products"]])

    _section_title(pdf, "Itens da sessão")
    _table(
        pdf,
        ["Estabelecimento", "Produto", "Qtd.", "Un.", "Valor", "Desconto"],
        [48, 70, 16, 12, 20, 20],
        [
            [
                item.get("Estabelecimento", ""),
                item.get("Produto", ""),
                item.get("Quantidade", ""),
                item.get("Unidade", ""),
                format_brl(item["valor"]),
                format_brl(item["desconto"]) if item["desconto"] else "-",
            ]
            for item in items
        ],
        ["L", "L", "R", "C", "R", "R"],
    )
    return bytes(pdf.output())
