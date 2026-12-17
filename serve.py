#!/usr/bin/env python3
"""SCHOLIUM local HTTP server for Mac & iPhone access over the same Wi-Fi."""
import http.server
import json
import os
import socket
import socketserver
import sys
import urllib.error
import urllib.request

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8090
ROOT = os.path.dirname(os.path.abspath(__file__))


def get_local_ip():
    import subprocess
    for iface in ("en0", "en1"):
        try:
            ip = subprocess.check_output(
                ["ipconfig", "getifaddr", iface],
                text=True,
                stderr=subprocess.DEVNULL,
            ).strip()
            if ip:
                return ip
        except Exception:
            pass
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


class ScholiumHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Target-Url, X-API-Key, anthropic-version")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        super().end_headers()

    def do_OPTIONS(self):
        self.send_response(204)
        self.end_headers()

    def do_POST(self):
        # Optional local proxy for API endpoints that block browser CORS (e.g. custom gateways)
        if self.path == "/api/proxy":
            length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(length) if length > 0 else b""
            try:
                payload = json.loads(raw_body.decode("utf-8"))
                target_url = payload.get("url", "")
                headers = payload.get("headers", {})
                body = payload.get("body")
                if not target_url.startswith("https://"):
                    raise ValueError("Only https:// target URLs are allowed.")
                data = json.dumps(body).encode("utf-8") if isinstance(body, (dict, list)) else (body or "").encode("utf-8")
                req = urllib.request.Request(target_url, data=data, headers=headers, method="POST")
                with urllib.request.urlopen(req, timeout=120) as resp:
                    resp_bytes = resp.read()
                    self.send_response(resp.status)
                    self.send_header("Content-Type", resp.headers.get("Content-Type", "application/json"))
                    self.end_headers()
                    self.wfile.write(resp_bytes)
            except urllib.error.HTTPError as e:
                err_bytes = e.read()
                self.send_response(e.code)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(err_bytes)
            except Exception as e:
                self.send_response(500)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"error": {"message": str(e)}}).encode("utf-8"))
            return

        self.send_response(404)
        self.end_headers()


if __name__ == "__main__":
    ip = get_local_ip()
    print("\n====================================================")
    print("  SCHOLIUM (DE / KO Academic Reading Studio) 起動中")
    print("====================================================")
    print(f"  PC / Mac から開く:  http://localhost:{PORT}")
    print(f"  スマホから開く:     http://{ip}:{PORT}")
    print("----------------------------------------------------")
    print("  ※ PC とスマホが同じ Wi-Fi に接続されている必要があります")
    print("  ※ iPhone Safari: [共有] → [ホーム画面に追加] でアプリ化")
    print("  ※ 終了するには Ctrl + C を押してください")
    print("====================================================\n")

    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer(("0.0.0.0", PORT), ScholiumHandler) as httpd:
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nサーバーを停止しました。")
