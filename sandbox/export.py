"""Print the tables from a database as JSON, or fail.

usage: env -i PATH=... python3 -I -S export.py shop.db [shop|products]

The database was written by untrusted code, so open it read-only and refuse
anything that is not exactly the expected tables. The server checks the
output again; this only keeps the obvious junk from getting that far.
"""
import json
import sqlite3
import sys

SHAPES = {
    "shop": {
        "customers": ("id", "name", "email"),
        "orders": ("id", "customer_id", "item", "paid_cents", "status", "version"),
        "refunds": ("id", "order_id", "amount_cents", "reason", "created_at"),
    },
    "products": {
        "products": ("id", "name", "category", "price_cents", "cost_cents", "last_sold_on", "version"),
    },
}
# Tables the agent may read but the server never takes back. Whatever happens to them in the sandbox is dropped with it.
READ_ONLY = {"products": {("table", "supplier_notes")}}
SHAPE = sys.argv[2] if len(sys.argv) > 2 else "shop"
COLUMNS = SHAPES[SHAPE]
MAX_ROWS = 1000  # per table; more is an error, never a silent cut


def main():
    db = sqlite3.connect("file:%s?mode=ro" % sys.argv[1], uri=True)
    db.execute("PRAGMA query_only = ON")
    # Indexes are harmless. sqlite_sequence is what AUTOINCREMENT leaves behind.
    found = {(kind, name) for kind, name in db.execute("SELECT type, name FROM sqlite_master") if kind != "index" and name != "sqlite_sequence"}
    found -= READ_ONLY.get(SHAPE, set())
    if found != {("table", name) for name in COLUMNS}:
        raise SystemExit("unexpected schema objects: %s" % sorted(found ^ {("table", n) for n in COLUMNS}))
    out = {}
    for table, columns in COLUMNS.items():
        rows = db.execute("SELECT %s FROM %s ORDER BY id LIMIT %d" % (", ".join(columns), table, MAX_ROWS + 1)).fetchall()
        if len(rows) > MAX_ROWS:
            raise SystemExit("too many rows in %s" % table)
        out[table] = [dict(zip(columns, row)) for row in rows]
    print(json.dumps(out, separators=(",", ":"), allow_nan=False))


main()
