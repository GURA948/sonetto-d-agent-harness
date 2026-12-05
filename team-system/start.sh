#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
group=${TEAM_GROUP:-portal}
[[ "$group" =~ ^[a-z][a-z0-9-]{0,30}$ ]]
export PAPERCLIP_INSTANCE_ID="$group" PAPERCLIP_HOME="$root/environments/teams/$group/paperclip"
export PORT=${TEAM_PORT:-33117} HOST=127.0.0.1 PAPERCLIP_BIND=loopback PAPERCLIP_UI_DEV_MIDDLEWARE=false
umask 077
mkdir -p "$PAPERCLIP_HOME"
secret="$PAPERCLIP_HOME/.agent-jwt"
if [[ ! -s "$secret" ]]; then
  (set -o noclobber; openssl rand -hex 32 > "$secret")
fi
export PAPERCLIP_AGENT_JWT_SECRET="$(cat "$secret")"
export PAPERCLIP_CONFIG="$PAPERCLIP_HOME/group.json"
python3 - "$PAPERCLIP_CONFIG" "$PAPERCLIP_HOME/instances/$group" <<'PYCONFIG'
from datetime import datetime, timezone
import json, os, sys
from pathlib import Path
config, location = map(Path, sys.argv[1:])
port = int(os.environ.get('TEAM_PG_PORT', '54329'))
if not 1 <= port <= 65535:
    raise ValueError('invalid embedded PostgreSQL port')
contents = {
    '$meta': {'version': 1, 'updatedAt': datetime.now(timezone.utc).isoformat(), 'source': 'configure'},
    'database': {'mode': 'postgres' if os.environ.get('TEAM_DATABASE_URL') else 'embedded-postgres',
                 'embeddedPostgresDataDir': str(location / 'db'), 'embeddedPostgresPort': port,
                 'backup': {'dir': str(location / 'data/backups')}},
    'logging': {'mode': 'file', 'logDir': str(location / 'logs')},
    'server': {'deploymentMode': 'local_trusted', 'exposure': 'private', 'host': '127.0.0.1',
               'bind': 'loopback', 'port': int(os.environ['PORT']), 'serveUi': True},
    'storage': {'provider': 'local_disk', 'localDisk': {'baseDir': str(location / 'data/storage')}},
    'secrets': {'provider': 'local_encrypted', 'localEncrypted': {'keyFilePath': str(location / 'secrets/master.key')}},
    'telemetry': {'enabled': False}, 'updates': {'checkEnabled': False},
}
config.write_text(json.dumps(contents, indent=2))
PYCONFIG
if [[ -n ${TEAM_DATABASE_URL:-} ]]; then
  export DATABASE_URL="$TEAM_DATABASE_URL"
else
  unset DATABASE_URL
fi
cd "$root/upstream/paperclip"
exec pnpm dev:server
