"""Independent synthetic fixtures and an independent reader for the XLSX export."""
from datetime import datetime, time
from pathlib import Path
from sys import argv

from openpyxl import Workbook, load_workbook
from openpyxl.comments import Comment
from openpyxl.utils.datetime import MAC_EPOCH, WINDOWS_EPOCH, to_excel
from openpyxl.workbook.defined_name import DefinedName
from openpyxl.worksheet.datavalidation import DataValidation
from openpyxl.worksheet.formula import ArrayFormula
from openpyxl.worksheet.table import Table

if len(argv) > 1:
    for path in argv[1:]:
        book = load_workbook(path)
        sheet = book["Ledger"]
        assert book.epoch == WINDOWS_EPOCH
        assert sheet["A1"].value == datetime(2024, 2, 29, 13, 30)
        assert sheet["A2"].value == time(8, 15)
        assert sheet["B1"].value == 125
        assert sheet["C1"].value == "=SUM(B1:B2)"
        assert load_workbook(path, data_only=True)["Ledger"]["C1"].value == 175
        [rule] = sheet.data_validations.dataValidation
        assert (str(rule.sqref), rule.type, rule.operator) == ("F1:F3", "date", "greaterThanOrEqual"), rule
        assert float(rule.formula1) == to_excel(datetime(2024, 2, 29)), rule.formula1
        print("PASS independent reader", Path(path).name)
else:
    for year, epoch in [(1900, WINDOWS_EPOCH), (1904, MAC_EPOCH)]:
        book = Workbook()
        book.epoch = epoch
        sheet = book.active
        sheet.title = "Ledger"
        sheet["A1"] = datetime(2024, 2, 29, 13, 30)
        sheet["A2"] = time(8, 15)
        sheet["B1"] = 125
        sheet["B2"] = 50
        sheet["C1"] = "=SUM(B1:B2)"
        sheet["D1"] = '="_xlfn.Keep this literal"'
        sheet["D2"] = "=_xlfn.UNRECOGNIZED(B1)"
        sheet["D3"] = "=_xlfn.TEXTBEFORE(\"red|blue\",\"|\")"
        # A rule on blank input cells. Its limit is a serial number in the workbook's own date system.
        rule = DataValidation(type="date", operator="greaterThanOrEqual", formula1=str(int(to_excel(datetime(2024, 2, 29), epoch))),
                              showErrorMessage=True)
        rule.add("F1:F3")
        sheet.add_data_validation(rule)
        book.save(f"ledger-{year}.xlsx")
    # Features that calculations depend on: tables, names, array formulas, rules on another sheet and what-if tables.
    book = Workbook()
    sheet = book.active
    sheet.title = "Orders"
    for row in [["Item", "Net", "Tax [%]"], ["Paper", 100, 20], ["Ink", 50, 10], ["Tape", 30, 0], ["Total", "=SUBTOTAL(109,Orders[Net])", None]]:
        sheet.append(row)
    table = Table(displayName="Orders", ref="A1:C5", totalsRowCount=1)
    sheet.add_table(table)
    table._initialise_columns()
    for column, name in zip(table.tableColumns, ["Item", "Net", "Tax [%]"]):
        column.name = name
    table.autoFilter = None
    other = book.create_sheet("Report 1")
    other["A1"] = "=SUM(Orders[Net])*VAT"
    other["A2"] = "=ROWS(Orders[])+COLUMNS(Orders[#All])"
    other["A3"] = "=INDEX(Orders[[Item]:[Net]],2,1)"
    other["A4"] = "=SUM(Orders[Tax '[%']])"
    other["A5"] = "=Orders[[#Totals],[Net]]"
    other["A6"] = "=Gross+Local"
    other["A7"] = "=Local"
    other["A8"] = "=COUNTA(Everything)"
    sheet["E2"] = "=Orders[[#This Row],[Net]]*2"
    sheet["E3"] = "=Orders[[#This Row],[Net]]*2"
    sheet["F2"] = "=Local"
    other["C1"] = ArrayFormula("C1:C3", "=Orders!B2:B4*2")
    other["D1"] = "=SUM(C1:C3)"
    book.defined_names["VAT"] = DefinedName("VAT", attr_text="1.25")
    book.defined_names["Gross"] = DefinedName("Gross", attr_text="SUM(Orders!$B$2:$B$4)*VAT")
    book.defined_names["Everything"] = DefinedName("Everything", attr_text="Orders!$A:$A")
    sheet.defined_names["Local"] = DefinedName("Local", attr_text="Orders!$B$2")
    other.defined_names["Local"] = DefinedName("Local", attr_text="Orders!$B$3")
    rule = DataValidation(type="list", formula1="Orders!$A$2:$A$4", showErrorMessage=True)
    rule.add("F1:F1048576")
    other.add_data_validation(rule)
    rule = DataValidation(type="textLength", operator="lessThanOrEqual", formula1="5", showErrorMessage=True)
    rule.add("G1:G9")
    other.add_data_validation(rule)
    other["H1"].comment = Comment("On a blank cell", "Reviewer")
    book.save("features.xlsx")

    # Metadata only. The fixtures contain no macro bodies or network data.
    from zipfile import ZipFile, ZIP_DEFLATED
    for kind in ("macro", "external", "drawing"):
        with ZipFile("ledger-1900.xlsx") as src, ZipFile(kind + ".xlsx", "w", ZIP_DEFLATED) as out:
            for name in src.namelist():
                data = src.read(name)
                if kind == "macro" and name == "[Content_Types].xml":
                    data = data.replace(b"openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
                                        b"ms-excel.sheet.macroEnabled.main+xml")
                if kind == "external" and name == "xl/_rels/workbook.xml.rels":
                    data = data.replace(b"</Relationships>", b'<Relationship Id="remote" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" TargetMode="External" Target="https://example.invalid/image.png"/></Relationships>')
                out.writestr(name, data)
            if kind == "drawing":
                out.writestr("xl/drawings/drawing1.xml", "<drawing/>")
