"""Generate the bundled listing table from exchange CSV exports."""
import csv
import json
from pathlib import Path
import re
import sys

DEFAULT = Path("/var/tmp/pms-isin-lists")
paths = [Path(p) for p in sys.argv[1:]] or [
    DEFAULT / name for name in ("EQUITY_L.csv", "eq_etfseclist.csv", "bse.csv")
]
if len(paths) != 3:
    sys.exit("Usage: python3 scripts/refresh-listings.py [EQUITY_L.csv eq_etfseclist.csv bse.csv]")

table = {}
for path, kind, is_bse in zip(paths, ("share", "fund", "share"), (False, False, True)):
    if not path.is_file():
        sys.exit(f"Missing exchange CSV: {path}")
    with path.open(encoding="utf-8-sig", newline="") as file:
        reader = csv.DictReader(file)
        headers = {re.sub(r"[^A-Z0-9]", "", h.upper()): h for h in reader.fieldnames or []}

        def column(*names):
            for name in names:
                if name in headers:
                    return headers[name]
            sys.exit(f"{path}: missing column ({', '.join(names)})")

        isin_col = column("ISINNUMBER", "ISIN", "ISINNO")
        symbol_col = column("SECURITYCODE", "SCRIPCODE", "SECURITYID") if is_bse else column("SYMBOL")
        name_col = column("SECURITYNAME", "ISSUERNAME", "NAMEOFCOMPANY", "COMPANYNAME", "NAME", "ETFNAME", "SCHEMENAME")
        count = 0
        for row in reader:
            isin, symbol, name = (row[key].strip() for key in (isin_col, symbol_col, name_col))
            if not re.fullmatch(r"IN[A-Z0-9]{9}[0-9]", isin) or not symbol or not name:
                continue
            entry = table.setdefault(isin, ["", "", kind, name])
            if is_bse:
                entry[1] = symbol
            else:
                entry[0] = symbol
                entry[2:] = [kind, name]
            count += 1
        if not count:
            sys.exit(f"{path}: no usable securities")

output = Path(__file__).resolve().parents[1] / "src/host/exchange-listings.json"
output.write_text(json.dumps(table, sort_keys=True, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
