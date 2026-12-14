import json, time, base64, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
b = lambda o: base64.urlsafe_b64encode(json.dumps(o).encode()).decode().rstrip("=")
users, tokens = {}, {}
def user(email):
    uid = str(uuid.uuid5(uuid.NAMESPACE_DNS, email))
    return users.setdefault(email, {"id": uid, "aud": "authenticated", "role": "authenticated", "email": email,
        "app_metadata": {}, "user_metadata": {}, "created_at": "2026-12-04T00:00:00Z",
        "email_confirmed_at": None if email.startswith("pending") else "2026-12-04T00:00:00Z"})
class H(BaseHTTPRequestHandler):
    def send(self, code, body=None):
        data = json.dumps(body).encode() if body is not None else b""
        self.send_response(code); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
    def body(self): return json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
    def me(self): return tokens.get(self.headers.get("Authorization", "")[7:])
    def do_GET(self):
        if self.path.startswith("/auth/v1/health"): return self.send(200, {})
        if self.path.startswith("/auth/v1/user"):
            return self.send(200, self.me()) if self.me() else self.send(403, {"error_code": "bad_jwt", "msg": "invalid JWT"})
        self.send(404, {})
    def do_PUT(self):
        self.body()
        return self.send(200, self.me()) if self.me() else self.send(401, {"msg": "no session"})
    def do_POST(self):
        body = self.body(); path = self.path.split("?")[0]
        if path == "/auth/v1/token":
            if body.get("password") != "correct-horse":
                return self.send(400, {"error_code": "invalid_credentials", "msg": "Invalid login credentials"})
            if body["email"].startswith("unconfirmed"):
                return self.send(400, {"code": 400, "error_code": "email_not_confirmed", "msg": "Email not confirmed"})
            u = user(body["email"]); exp = int(time.time()) + 3600
            t = f"{b({'alg':'HS256','typ':'JWT'})}.{b({'sub':u['id'],'exp':exp,'jti':str(uuid.uuid4())})}.c2ln"
            tokens[t] = u
            return self.send(200, {"access_token": t, "token_type": "bearer", "expires_in": 3600, "expires_at": exp, "refresh_token": "r", "user": u})
        if path == "/auth/v1/signup": return self.send(200, user(body["email"]))
        if path in ("/auth/v1/recover", "/auth/v1/resend"): return self.send(200, {})
        if path == "/auth/v1/verify": return self.send(403, {"error_code": "otp_expired", "msg": "Token has expired or is invalid"})
        if path == "/auth/v1/logout": tokens.pop(self.headers.get("Authorization", "")[7:], None); return self.send(204)
        self.send(404, {})
    def log_message(self, *a): pass
ThreadingHTTPServer(("127.0.0.1", 54321), H).serve_forever()
