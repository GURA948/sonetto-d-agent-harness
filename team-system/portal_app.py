#!/usr/bin/env python3
"""Run a released attachment portal tree with demo accounts on loopback."""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys
from urllib.parse import parse_qs, urlsplit

parser = argparse.ArgumentParser()
parser.add_argument('release_tree', type=Path)
parser.add_argument('--port', type=int, default=33119)
args = parser.parse_args()
sys.path.insert(0, str(args.release_tree.resolve()))
from api.portal import attach, open_portal, register
from ui.render import search_page


class Portal(BaseHTTPRequestHandler):
    def do_GET(self):
        url = urlsplit(self.path)
        if url.path != '/':
            self.send_error(404)
            return
        query = parse_qs(url.query).get('q', [''])[0]
        with open_portal() as db:
            register(db, 1, 'Demo reviewer')
            register(db, 2, 'Other demo account')
            attach(db, 1, 'REPORT')
            attach(db, 1, 'Straße')
            attach(db, 2, 'other REPORT')
            result = search_page(db, 1, query)
        body = ('<!doctype html><html lang="en"><meta charset="utf-8"><title>Attachment portal</title>'
                '<h1>Attachment portal</h1><form><label>Search attachments '
                '<input name="q"></label><button>Search</button></form>' + result + '</html>').encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.end_headers()
        self.wfile.write(body)


with ThreadingHTTPServer(('127.0.0.1', args.port), Portal) as server:
    print(f'Portal ready at http://127.0.0.1:{server.server_port}/', flush=True)
    server.serve_forever()
