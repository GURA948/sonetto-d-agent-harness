"""Deterministic code editor invoked by the demo model's Harness tool call."""
from pathlib import Path
import sys

source = Path('api/portal.py')
before = source.read_text()
ascii_expression = 'instr(lower(title), lower(?))'
if sys.argv[1] == 'implement':
    old, new = 'instr(title, ?)', ascii_expression
elif sys.argv[1] == 'repair':
    old, new = ascii_expression, 'instr(casefold(title), casefold(?))'
else:
    raise ValueError('invalid phase')
if new in before:
    sys.exit(0)
if before.count(old) != 1:
    raise RuntimeError('unexpected portal code')
after = before.replace(old, new)
if sys.argv[1] == 'repair':
    after = after.replace("    db.execute('PRAGMA foreign_keys = ON')",
                          "    db.create_function('casefold', 1, str.casefold, deterministic=True)\n"
                          "    db.execute('PRAGMA foreign_keys = ON')")
source.write_text(after)
