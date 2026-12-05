"""Independent HTTP behavior checks, executed on the candidate and released tree."""
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
import subprocess
import sys
from threading import Thread
from urllib.request import urlopen
from urllib.parse import urlencode, parse_qs, urlsplit

sys.path.insert(0, str(Path.cwd()))
from api.portal import attach, open_portal, register, search

subprocess.run([sys.executable, '-B', '-m', 'unittest', 'discover', '-s', 'tests'], check=True)


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        query = parse_qs(urlsplit(self.path).query)
        with open_portal() as db:
            register(db, 1, 'own')
            register(db, 2, 'other')
            attach(db, 1, 'REPORT')
            attach(db, 2, 'other REPORT')
            attach(db, 1, 'Straße')
            body = json.dumps(search(db, 1, query['q'][0])).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(body)


with HTTPServer(('127.0.0.1', 0), Handler) as server:
    thread = Thread(target=server.serve_forever)
    thread.start()
    try:
        def titles(query):
            with urlopen(f'http://127.0.0.1:{server.server_port}/search?' + urlencode({'q': query}), timeout=5) as response:
                return [record['title'] for record in json.load(response)]
        assert titles('report') == ['REPORT'], 'ASCII search and account boundary'
        if sys.argv[1] == 'repair':
            assert titles('STRASSE') == ['Straße'], 'UNICODE_SEARCH'
        print('Portal HTTP acceptance passed', flush=True)
    finally:
        server.shutdown()
        thread.join()
