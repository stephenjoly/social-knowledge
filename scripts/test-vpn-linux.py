#!/usr/bin/env python3
"""Disposable Linux-container proof; generates synthetic keys, never prints them."""
import importlib.util
import ipaddress
import json
import os
import pathlib
import socket
import socketserver
import struct
import subprocess
import sys
import threading
import time
import urllib.request
import uuid

os.environ["SK_VPN_PROBE_URL"] = "http://vpn-proof.invalid:8081"
os.environ["DATA_DIR"] = "/tmp/sk-vpn-fixture"
os.environ["SYNTHETIC_APP_SECRET"] = "synthetic-not-a-real-secret"
module_path = os.environ.get("SK_VPN_SUPERVISOR_MODULE", "/opt/vpn/supervisor.py")
spec = importlib.util.spec_from_file_location("vpn_supervisor", module_path)
vpn = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vpn)


def check(condition, message):
    if not condition:
        raise AssertionError(message)
    print("PASS: " + message, flush=True)


def keypair():
    private = vpn.run(["wg", "genkey"])
    return private, vpn.run(["wg", "pubkey"], private + "\n")


class HTTP(socketserver.StreamRequestHandler):
    def handle(self):
        self.request.settimeout(5)
        while self.rfile.readline().strip():
            pass
        body = json.dumps({"ip": self.client_address[0]}).encode()
        self.wfile.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                         + b"Content-Length: " + str(len(body)).encode()
                         + b"\r\nConnection: close\r\n\r\n" + body)


class DNS(socketserver.BaseRequestHandler):
    def handle(self):
        query, transport = self.request
        # Bounded synthetic A/AAAA answer for exactly the test hostname.
        end = 12
        while end < len(query) and query[end]:
            end += query[end] + 1
        end += 1
        qtype = struct.unpack("!H", query[end:end + 2])[0]
        data = socket.inet_aton("10.254.237.1") if qtype == 1 else socket.inet_pton(socket.AF_INET6, "fd73:237::1")
        answer = b"\xc0\x0c" + struct.pack("!HHIH", qtype, 1, 10, len(data)) + data
        response = query[:2] + b"\x81\x80\x00\x01\x00\x01\x00\x00\x00\x00" + query[12:end + 4] + answer
        transport.sendto(response, self.client_address)


def start(server):
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def direct():
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open("http://127.0.0.1:8081", timeout=2) as response:
        return json.load(response)["ip"]


def application_proof(profile):
    cookie = ""
    application = None
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def api(route, method="GET", payload=None):
        headers = {"Content-Type": "application/json", "Origin": "http://127.0.0.1:8787"}
        if cookie:
            headers["Cookie"] = cookie
        request = urllib.request.Request("http://127.0.0.1:8787" + route,
            data=json.dumps(payload).encode() if payload is not None else None,
            method=method, headers=headers)
        with opener.open(request, timeout=40) as response:
            return json.load(response), response.headers

    def start_application(supervised=True):
        command = ["python3", module_path] if supervised else vpn.unprivileged(["node", "/app/dist/index.js"])
        child = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            env={**os.environ, "DATA_DIR": "/data", "VAULT_DIR": "/vault", "MEDIA_DIR": "/media",
                 "API_TOKEN": "synthetic-vpn-integration-token-no-real-credentials",
                 "APP_URL": "http://127.0.0.1:8787", "HOST": "127.0.0.1",
                 "LOG_LEVEL": "silent", "NODE_ENV": "production"})
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline and child.poll() is None:
            try:
                api("/health")
                return child
            except Exception:
                time.sleep(.2)
        child.terminate()
        child.wait(timeout=10)
        raise AssertionError("application failed to start")

    try:
        application = start_application()
        check(True, "actual application image starts under the supervisor")
        unused, headers = api("/api/auth/setup", "POST", {
            "username": "synthetic-vpn-admin", "password": "Synthetic-Vpn-Integration-2026!",
            "administratorAcknowledged": True})
        cookie = headers["Set-Cookie"].split(";", 1)[0]
        state, unused = api("/api/v1/admin/download-network", "PUT", {"profile": profile})
        check(state["enabled"] and state["ready"] and state["exitIp"] == "10.254.237.2",
              "actual admin API activates the isolated synthetic VPN")
        check(profile["privateKey"] not in json.dumps(state), "actual admin API redacts saved keys")
        namespace_status = vpn.rpc(vpn.SOCKET, {"operation": "status"})
        work = pathlib.Path("/data/work") / str(uuid.uuid4())
        vpn.run(vpn.unprivileged(["mkdir", "-p", str(work)]))
        args = ["--ignore-config", "--no-playlist", "--no-progress", "--newline",
                "--restrict-filenames", "--format", "bestvideo*+bestaudio/best/bestvideo",
                "--write-info-json", "--output", str(work / "source.%(ext)s"),
                "--", "https://www.facebook.com/reel/vpn-proof"]
        try:
            result = vpn.rpc(vpn.SOCKET, {"operation": "download", "args": args,
                "generation": namespace_status["generation"]})
        except vpn.VpnError as error:
            print("Broker diagnostic category: " + str(error.error_type), flush=True)
            raise
        check(result["returncode"] == 0 and json.loads(result["stdout"])["ip"] == "10.254.237.2",
              "actual supervisor RPC executes downloads only through WireGuard")
        application.terminate()
        application.wait(timeout=10)
        application = start_application()
        state, unused = api("/api/v1/admin/download-network")
        check(state["enabled"] and state["ready"], "application restart restores persisted protection before readiness")
        application.terminate()
        application.wait(timeout=10)
        application = start_application(supervised=False)
        state, unused = api("/api/v1/admin/download-network")
        check(state["enabled"] and not state["ready"] and not state["available"],
              "ordinary startup cannot bypass a saved protection requirement")
        check(direct() == "127.0.0.1", "main networking remains usable with the supervisor absent")
    finally:
        if application is not None and application.poll() is None:
            application.terminate()
            application.wait(timeout=10)


server_private, server_public = keypair()
client_private, client_public = keypair()
namespace = None
http = None
dns = None
try:
    vpn.run(["ip", "link", "add", "skproof", "type", "wireguard"])
    vpn.run(["wg", "setconf", "skproof", "/dev/stdin"],
            "[Interface]\nPrivateKey=" + server_private +
            "\nListenPort=51889\n[Peer]\nPublicKey=" + client_public +
            "\nAllowedIPs=10.254.237.2/32,fd73:237::2/128\n")
    vpn.run(["ip", "address", "add", "10.254.237.1/24", "dev", "skproof"])
    vpn.run(["ip", "-6", "address", "add", "fd73:237::1/64", "dev", "skproof"])
    vpn.run(["ip", "link", "set", "skproof", "up"])
    http = start(socketserver.ThreadingTCPServer(("0.0.0.0", 8081), HTTP))
    dns = start(socketserver.ThreadingUDPServer(("10.254.237.1", 53), DNS))
    check(direct() == "127.0.0.1", "ordinary application networking works")
    profile = {"privateKey": client_private, "publicKey": server_public,
               "addresses": ["10.254.237.2/32", "fd73:237::2/128"],
               "dns": ["10.254.237.1"], "endpoint": "127.0.0.1:51889",
               "allowedIps": ["0.0.0.0/0", "::/0"], "persistentKeepalive": 1}
    if os.environ.get("SK_VPN_TEST_ONLY_APPLICATION") == "1":
        application_proof(profile)
        print("Packaged application VPN proof passed.", flush=True)
        sys.exit(0)
    namespace = vpn.Namespace(profile)
    check(namespace.call("probe")["exitIp"] == "10.254.237.2",
          "DNS and HTTP use the synthetic WireGuard peer")
    namespace.call("resume", generation=1)
    work = pathlib.Path(os.environ["DATA_DIR"]) / "work" / str(uuid.uuid4())
    work.mkdir(parents=True)
    work.chmod(0o777)
    args = ["--ignore-config", "--no-playlist", "--no-progress", "--newline",
            "--restrict-filenames", "--format", "bestvideo*+bestaudio/best/bestvideo",
            "--write-info-json", "--output", str(work / "source.%(ext)s"),
            "--", "https://www.facebook.com/reel/vpn-proof"]
    result = namespace.call("download", args=args, generation=1)
    check(result["returncode"] == 0, "protected downloader process executes")
    process = json.loads(result["stdout"])
    check(process["uid"] == 1000 and int(process["capabilities"], 16) == 0,
          "downloader has no root identity or effective capabilities")
    check(process["noNewPrivileges"] == "1", "downloader cannot acquire executable privileges")
    check(not process["secretInherited"] and process["ip"] == "10.254.237.2",
          "downloader inherits VPN networking but no application secrets")
    rejected = False
    try:
        namespace.call("download", args=args, generation=0)
    except vpn.VpnError:
        rejected = True
    check(rejected, "stale-generation downloads are refused")
    (work / "download.pid").unlink()
    cancellation = []
    def sleeping_download():
        cancellation.append(namespace.call("download", args=args[:-1] + [
            "https://www.facebook.com/reel/vpn-proof-sleep"], generation=1))
    thread = threading.Thread(target=sleeping_download)
    thread.start()
    deadline = time.monotonic() + 5
    while not (work / "download.pid").exists() and time.monotonic() < deadline:
        time.sleep(.05)
    check((work / "download.pid").exists(), "in-flight synthetic download started")
    namespace.call("cancel")
    thread.join(timeout=5)
    check(not thread.is_alive() and cancellation[0]["returncode"] != 0,
          "supervisor cancels unprivileged in-flight download groups")
    links = vpn.run(["nsenter", "-t", str(namespace.process.pid), "-n", "ip", "-j", "link"])
    names = {item["ifname"] for item in json.loads(links)}
    check(names == {"lo", namespace.interface}, "download namespace has no physical interface")
    for version, destination in (("-4", "198.51.100.1"), ("-6", "2001:db8::1")):
        route = vpn.run(["nsenter", "-t", str(namespace.process.pid), "-n",
                         "ip", version, "route", "get", destination])
        check(namespace.interface in route, version + " traffic has only a tunnel route")
    # A failed tunnel must not borrow the app's working connection.
    vpn.run(["ip", "link", "set", "skproof", "down"])
    failed = False
    try:
        namespace.call("probe")
    except vpn.VpnError:
        failed = True
    check(failed, "tunnel outage blocks protected DNS/HTTP")
    check(direct() == "127.0.0.1", "application connection survives VPN outage")
    vpn.run(["ip", "link", "set", "skproof", "up"])
    recovered = False
    deadline = time.monotonic() + 40
    while time.monotonic() < deadline:
        try:
            recovered = namespace.call("probe")["exitIp"] == "10.254.237.2"
            if recovered:
                break
        except vpn.VpnError:
            time.sleep(1)
    check(recovered, "protected connection recovers")
    # No fallback route exists when the VPN interface itself disappears.
    vpn.run(["nsenter", "-t", str(namespace.process.pid), "-n",
             "ip", "link", "del", namespace.interface])
    failed = False
    try:
        namespace.call("probe")
    except vpn.VpnError:
        failed = True
    check(failed, "deleted interface cannot cause direct fallback")
    check(direct() == "127.0.0.1", "main app remains available after tunnel deletion")
    namespace.close()
    namespace = None
    if os.environ.get("SK_VPN_TEST_APPLICATION") == "1":
        application_proof(profile)
    print("VPN namespace proof passed; no real credentials or public download used.", flush=True)
finally:
    if namespace:
        namespace.close()
    for server in (http, dns):
        if server:
            server.shutdown()
            server.server_close()
    subprocess.run(["ip", "link", "del", "skproof"], stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL, check=False)
