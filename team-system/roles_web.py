"""Loopback project settings for the isolated gura role trial."""
from html import escape
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import URLError
from urllib.parse import parse_qs, urlsplit

import live_harness
import role_profiles
import team


PORT = 33123
HOST = f'127.0.0.1:{PORT}'
MODES = {'advise': '只读分析与协作', 'implement': '项目实现', 'review': '独立验收'}
STYLE = '''
:root{font:16px/1.55 system-ui,sans-serif;color:#202d2b;background:#f5f6f2;color-scheme:light}
*{box-sizing:border-box}body{margin:0}main{width:min(100% - 2.5rem,58rem);margin:3rem auto}
a{color:#245e51}h1{margin:.35rem 0 1.5rem;font-size:2rem;letter-spacing:-.035em}
h2{font-size:1.19rem;margin:0 0 1rem}p{margin:.35rem 0 1rem}.layout{display:grid;gap:1.5rem;grid-template-columns:minmax(0,5fr) minmax(0,3fr);align-items:start}
section{background:#fff;border:1px solid #d9e0da;border-radius:12px;padding:1.4rem}label{display:block;font-weight:600;margin-top:1rem}
input,select,textarea{width:100%;margin:.25rem 0 0;padding:.55rem .65rem;font:inherit;border:1px solid #919f98;border-radius:6px;background:#fff;color:inherit}
textarea{resize:vertical}button{margin-top:1.15rem;padding:.55rem .9rem;font:inherit;font-weight:650;color:#fff;background:#275749;border:0;border-radius:6px;cursor:pointer}
:focus-visible{outline:3px solid #326c9d;outline-offset:3px}small,.meta{color:#4f625a}.meta{margin:.15rem 0;overflow-wrap:anywhere}
ul{padding-left:1.2rem;margin:0}li{margin:.65rem 0;overflow-wrap:anywhere}.roles{list-style:none;padding:0}.roles li+li{border-top:1px solid #dee5e0;padding-top:.65rem}
.error{color:#8b281f}.success{color:#275749}@media(max-width:44rem){main{margin:1.5rem auto}.layout{grid-template-columns:1fr}}
'''


class Settings(BaseHTTPRequestHandler):
    def page(self, content, status=HTTPStatus.OK):
        body = (f'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" '
                f'content="width=device-width, initial-scale=1"><title>gura 小组设置</title>'
                f'<style>{STYLE}</style><main>{content}</main></html>').encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(body)

    def target(self):
        uri = urlsplit(self.path)
        if self.headers.get('Host') != HOST or uri.path != '/' or uri.netloc:
            raise ValueError('入口不可用。')
        params = parse_qs(uri.query)
        project = params.get('project', [None])[0]
        return (team.project_root(project) if project else None), params.get('created', [''])[0]

    def do_GET(self):
        try:
            project, created = self.target()
        except ValueError:
            self.page('<h1>入口不可用</h1>', HTTPStatus.NOT_FOUND)
            return
        if project is None:
            projects = sorted((team.STATE / 'projects').glob('*/route.json'), reverse=True)
            links = ''.join(f'<li><a href="/?project={escape(route.parent.name)}">'
                            f'Focus Summary · {escape(route.parent.name[:8])}</a></li>' for route in projects)
            self.page(f'<h1>gura 小组设置</h1><section><h2>选择项目</h2>'
                      f'{f"<ul>{links}</ul>" if links else "<p>当前没有已建立小组的项目。</p>"}</section>')
            return
        self.render_project(project, created=created)

    def render_project(self, project, *, created='', error='', values=None, status=HTTPStatus.OK):
        route = role_profiles.read_route(project)
        if route is None:
            self.page('<h1>找不到此项目</h1><a href="/">返回项目列表</a>', HTTPStatus.NOT_FOUND)
            return
        values = values or {}
        default, models = live_harness.gateway_models()

        def options(items, key):
            return ''.join(f'<option value="{escape(value)}"{" selected" if value == values.get(key) else ""}>'
                           f'{escape(label)}</option>' for value, label in items)

        def filled(key):
            return escape(values.get(key, ''))

        roles = ''.join(f'<li><strong>{escape(profile["name"])}</strong>'
                        f'<p class="meta">{escape(slug)} · {MODES[profile["mode"]]} · '
                        f'{escape(profile["model"] or default["model"])}</p>'
                        f'<p>{escape(profile["description"])}</p></li>'
                        for slug, profile in route['profiles'].items())
        notice = f'<p class="error" role="alert">{escape(error)}</p>' if error else ''
        if created in route['profiles']:
            notice = f'<p class="success" role="status">已创建 {escape(route["profiles"][created]["name"])}，gura 可以派工。</p>'
        self.page(f'''
<a href="/">← 项目列表</a><h1>gura 小组设置</h1>
<p class="meta">Focus Summary · {project.name[:8]}</p>{notice}
<div class="layout">
 <section><h2>新建子智能体角色</h2>
  <form method="post" action="/?project={project.name}">
   <label for="name">角色名称</label><input id="name" name="name" maxlength="80" required value="{filled('name')}">
   <label for="slug">角色代号</label><input id="slug" name="slug" aria-describedby="slug-help" pattern="[a-z][a-z0-9\\-]{{1,30}}" required value="{filled('slug')}">
   <small id="slug-help">gura 派工使用。2–31 个小写字母、数字或连字符，以字母开头。</small>
   <label for="description">什么时候用它</label><textarea id="description" name="description" rows="2" maxlength="300" required>{filled('description')}</textarea>
   <label for="instructions">角色指令</label><textarea id="instructions" name="instructions" rows="4" maxlength="4000" required>{filled('instructions')}</textarea>
   <label for="mode">工具权限</label><select id="mode" name="mode">{options(MODES.items(), 'mode')}</select>
   <label for="model">模型</label><select id="model" name="model">{options([('', f'沿用网关默认 · {default["model"]}'), *((model, model) for model in models)], 'model')}</select>
   <button type="submit">创建角色</button>
  </form>
 </section>
 <section><h2>已创建角色</h2>{f'<ul class="roles">{roles}</ul>' if roles else '<p class="meta">暂无自定义角色。</p>'}</section>
</div>''', status)

    def do_POST(self):
        try:
            project, _ = self.target()
            length = int(self.headers.get('Content-Length', 0))
            if (project is None or self.headers.get('Origin') != f'http://{HOST}'
                    or self.headers.get_content_type() != 'application/x-www-form-urlencoded'
                    or not 0 < length <= 65536):
                raise ValueError()
            values = {name: value[-1] for name, value in parse_qs(
                self.rfile.read(length).decode('utf-8'), keep_blank_values=True).items()}
        except ValueError:
            self.page('<h1>无法提交角色</h1>', HTTPStatus.BAD_REQUEST)
            return
        if not (project / 'route.json').is_file():
            self.render_project(project)
            return
        try:
            role_profiles.create(project, values)
        except ValueError as exc:
            self.render_project(project, error=str(exc), values=values, status=HTTPStatus.BAD_REQUEST)
            return
        except (RuntimeError, URLError, TimeoutError):
            self.render_project(project, error='暂未完成 Paperclip 登记。请用相同配置重试。',
                                values=values, status=HTTPStatus.BAD_GATEWAY)
            return
        self.send_response(HTTPStatus.SEE_OTHER)
        self.send_header('Location', f'/?project={project.name}&created={values["slug"].strip()}')
        self.end_headers()


if __name__ == '__main__':
    if team.GROUP != 'project-roles' or team.BASE != 'http://127.0.0.1:33122/api':
        raise SystemExit('Use project-roles on the reserved Paperclip port 33122.')
    ThreadingHTTPServer(('127.0.0.1', PORT), Settings).serve_forever()
