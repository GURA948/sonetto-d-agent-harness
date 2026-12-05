#!/usr/bin/env python3
"""Create a private group export with a Paperclip SQL backup and project state."""
import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tarfile
from datetime import datetime, timezone

import team

parser = argparse.ArgumentParser()
parser.add_argument('key')
args = parser.parse_args()
os.umask(0o077)
root = team.project_root(args.key)
assert (root / 'delivery.json').is_file()
route = team.load_optional(root / 'route.json')
issues = [i for i in team.http(f"/companies/{route['company']}/issues", agent=False)
          if i['projectId'] == route['project']]
if not issues or any(i['status'] != 'done' for i in issues):
    raise RuntimeError('quiesce project execution before exporting')
response = team.http('/instance/database-backups', {}, agent=False)
source = Path(response['backupFile']).resolve()
if not source.is_relative_to(team.STATE / 'paperclip'):
    raise RuntimeError('unexpected backup path')
with gzip.open(source, 'rb') as file:
    while file.read(1024 * 1024):
        pass
folder = team.STATE / 'exports'
folder.mkdir(exist_ok=True)
stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
bundle = folder / f'{team.GROUP}-{stamp}.tar.gz'
manifest = folder / f'{team.GROUP}-{stamp}.json'
paperclip = team.STATE / 'paperclip'
runtime = paperclip / 'instances' / team.GROUP
# The official backup is instance-wide. Include all project state in this group.
members = [team.STATE / 'projects', source, paperclip / '.agent-jwt', runtime / 'secrets',
           runtime / 'data' / 'run-logs']
args = [str(p.relative_to(team.STATE)) for p in members if p.exists()]
subprocess.run(['tar', '--exclude=plugins', '--exclude=__pycache__', '-czf', str(bundle), '-C', str(team.STATE), *args], check=True)
digest = hashlib.sha256()
with bundle.open('rb') as file:
    for data in iter(lambda: file.read(1024 * 1024), b''):
        digest.update(data)
with tarfile.open(bundle) as file:
    names = file.getnames()
    if not any('sessions/' in name for name in names) or str(source.relative_to(team.STATE)) not in names:
        raise RuntimeError('backup lacks sessions or database')
details = {'group': team.GROUP, 'expectedStatePath': str(team.STATE), 'sha256': digest.hexdigest(),
           'bytes': bundle.stat().st_size, 'members': len(names), 'sql': str(source.relative_to(team.STATE)),
           'dshSessionsIncluded': True, 'project': route['project'], 'archive': str(bundle)}
team.save(manifest, details)
print(json.dumps(details))
