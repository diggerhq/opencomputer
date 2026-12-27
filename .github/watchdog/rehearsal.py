import http.server, os, subprocess, threading, time
down = os.environ.get("DEAD") == "true"
up_at = 0
def git(*a): return subprocess.run(["git", *a], capture_output=True, text=True)
def deploy():
    global down, up_at
    if down: return
    subprocess.run(["git", "init", "-q", "--bare", "/tmp/prod.git"])
    url = git("remote", "get-url", "origin").stdout.strip()
    while True:
        subprocess.run(["git", "-C", "/tmp/prod.git", "fetch", "-q", "--depth=1", url, "+refs/heads/" + os.environ["BRANCH"] + ":refs/heads/prod"])
        r = git("-C", "/tmp/prod.git", "show", "prod:web/BROKEN")
        if r.returncode == 0: down, up_at = True, time.time() + 120
        elif time.time() > up_at: down = False
        time.sleep(5)
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def go(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        c, b = {"/health": (200, '{"ok":true}'), "/": (200, "<title>OpenComputer</title>"),
                "/api/managed-agents/computer/me": (401, '"unauthenticated"'),
                "/v1/computer/agent/connect": (401, '"computer_connect_code_invalid"')}[self.path]
        if down: c, b = 503, "down"
        self.send_response(c); self.end_headers(); self.wfile.write(b.encode())
    do_GET = do_POST = go
threading.Thread(target=deploy, daemon=True).start()
http.server.ThreadingHTTPServer(("127.0.0.1", 8099), H).serve_forever()
