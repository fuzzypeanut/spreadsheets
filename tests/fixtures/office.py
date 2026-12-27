"""Independent synthetic fixtures and an independent reader for the XLSX export."""
from datetime import datetime, time
from pathlib import Path
from sys import argv

from openpyxl import Workbook, load_workbook
from openpyxl.utils.datetime import MAC_EPOCH, WINDOWS_EPOCH, to_excel
from openpyxl.worksheet.datavalidation import DataValidation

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
