#!/usr/bin/env python3
"""Single-container WireGuard broker. No shell, wg-quick, or uploaded scripts."""
import ctypes
import ipaddress
import json
import os
import pathlib
import re
import signal
import socket
import socketserver
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import uuid

SOCKET = "/tmp/social-knowledge-vpn.sock"
PROBE = os.environ.get("SK_VPN_PROBE_URL", "https://api.ipify.org?format=json")
NODE_UID = 1000
NODE_GID = 1000
MAX_MESSAGE = 131072
LIBC = ctypes.CDLL(None, use_errno=True)


class VpnError(Exception):
    def __init__(self, code, error_type=None):
        super().__init__(code)
        self.error_type = error_type


def run(args, data=None):
    result = subprocess.run(args, input=data, text=True, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=10, check=False)
    if result.returncode:
        raise VpnError("network_setup_failed")
    return result.stdout.strip()


def unprivileged(args):
    # Avoid Python preexec_fn in a multithreaded supervisor. setpriv performs
    # identity/capability changes immediately before exec in the child.
    return ["setpriv", "--reuid=" + str(NODE_UID), "--regid=" + str(NODE_GID),
            "--clear-groups", "--inh-caps=-all", "--ambient-caps=-all",
            "--no-new-privs", "--pdeathsig", "TERM", "--", *args]


def rpc(path, payload, timeout=20):
    with socket.socket(socket.AF_UNIX) as connection:
        connection.settimeout(timeout)
        connection.connect(path)
        connection.sendall(json.dumps(payload).encode() + b"\n")
        with connection.makefile("rb") as stream:
            line = stream.readline(MAX_MESSAGE + 1)
        if not line or len(line) > MAX_MESSAGE:
            raise VpnError("supervisor_unavailable")
        response = json.loads(line)
        if not response.get("ok"):
            raise VpnError(response.get("error", "supervisor_unavailable"), response.get("errorType"))
        return response["result"]


def read_exact(stream, size):
    value = b""
    while len(value) < size:
        part = stream.read(size - len(value))
        if not part:
            raise VpnError("dns_unavailable")
        value += part
    return value


def dns_exchange(query, servers, tcp):
    for address in servers:
        family = socket.AF_INET6 if ipaddress.ip_address(address).version == 6 else socket.AF_INET
        try:
            with socket.socket(family, socket.SOCK_STREAM if tcp else socket.SOCK_DGRAM) as upstream:
                upstream.settimeout(2)
                upstream.connect((address, 53))
                if tcp:
                    upstream.sendall(struct.pack("!H", len(query)) + query)
                    with upstream.makefile("rb") as stream:
                        size = struct.unpack("!H", read_exact(stream, 2))[0]
                        return read_exact(stream, size)
                upstream.sendall(query)
                return upstream.recv(65535)
        except (OSError, VpnError):
            continue
    raise VpnError("dns_unavailable")


def start_dns(servers):
    # Compose/Swarm provide a loopback DNS stub. The new network namespace has
    # its own loopback; binding the same address cannot reach Docker's host stub.
    listeners = []
    for line in pathlib.Path("/etc/resolv.conf").read_text().splitlines():
        fields = line.split()
        if len(fields) >= 2 and fields[0] == "nameserver":
            address = ipaddress.ip_address(fields[1])
            if not address.is_loopback:
                raise VpnError("docker_dns_required")
            if address.version != 4:
                raise VpnError("docker_dns_required")
            listeners.append(str(address))
    if not listeners:
        raise VpnError("docker_dns_required")

    class UDP(socketserver.BaseRequestHandler):
        def handle(self):
            query, transport = self.request
            try:
                transport.sendto(dns_exchange(query, servers, False), self.client_address)
            except (OSError, VpnError):
                pass

    class TCP(socketserver.StreamRequestHandler):
        def handle(self):
            self.request.settimeout(5)
            try:
                size = struct.unpack("!H", read_exact(self.rfile, 2))[0]
                response = dns_exchange(read_exact(self.rfile, size), servers, True)
                self.wfile.write(struct.pack("!H", len(response)) + response)
            except (OSError, VpnError):
                pass

    servers_started = []
    for address in sorted(set(listeners)):
        for server_type, handler in ((socketserver.ThreadingUDPServer, UDP),
                                     (socketserver.ThreadingTCPServer, TCP)):
            server = server_type((address, 53), handler)
            server.daemon_threads = True
            threading.Thread(target=server.serve_forever, daemon=True).start()
            servers_started.append(server)
    return servers_started


def validate_profile(profile):
    import base64
    if not isinstance(profile, dict):
        raise VpnError("invalid_profile")
    allowed = {"privateKey", "publicKey", "presharedKey", "addresses", "dns",
               "allowedIps", "endpoint", "persistentKeepalive", "mtu"}
    if set(profile) - allowed:
        raise VpnError("invalid_profile")
    for key in ("privateKey", "publicKey", "presharedKey"):
        value = profile.get(key)
        if key == "presharedKey" and value is None:
            continue
        try:
            if not isinstance(value, str) or len(base64.b64decode(value, validate=True)) != 32:
                raise ValueError()
        except (ValueError, TypeError):
            raise VpnError("invalid_profile") from None
    try:
        addresses = profile["addresses"]
        dns = profile["dns"]
        allowed_ips = profile["allowedIps"]
        if not isinstance(addresses, list) or not 1 <= len(addresses) <= 4:
            raise ValueError()
        if not isinstance(dns, list) or not 1 <= len(dns) <= 4:
            raise ValueError()
        for value in addresses:
            ipaddress.ip_interface(value)
        for value in dns:
            address = ipaddress.ip_address(value)
            if (address.is_loopback or address.is_unspecified or address.is_multicast
                    or (address.version == 6 and address.ipv4_mapped is not None)):
                raise ValueError()
        if not isinstance(allowed_ips, list) or set(allowed_ips) not in (
                {"0.0.0.0/0"}, {"0.0.0.0/0", "::/0"}):
            raise ValueError()
        if not any(ipaddress.ip_interface(value).version == 4 for value in addresses):
            raise ValueError()
        if "::/0" in allowed_ips and not any(ipaddress.ip_interface(value).version == 6 for value in addresses):
            raise ValueError()
        endpoint = profile["endpoint"]
        if not isinstance(endpoint, str) or len(endpoint) > 300 or re.search(r"[\s/@\\#?]", endpoint):
            raise ValueError()
        host, port = endpoint.rsplit(":", 1)
        host = host.strip("[]")
        if not host or not port.isdigit() or not 1 <= int(port) <= 65535:
            raise ValueError()
        for field, minimum, maximum in (("mtu", 1280, 9000), ("persistentKeepalive", 0, 65535)):
            if field in profile and (type(profile[field]) is not int or
                                     not minimum <= profile[field] <= maximum):
                raise ValueError()
    except (ValueError, KeyError, TypeError):
        raise VpnError("invalid_profile") from None
    return profile


class Namespace:
    def __init__(self, profile):
        self.directory = tempfile.TemporaryDirectory(prefix="sk-vpn-ns-")
        self.path = self.directory.name + "/control.sock"
        self.process = None
        self.lifetime_write = None
        self.interface = "sk" + uuid.uuid4().hex[:10]
        try:
            profile = validate_profile(profile).copy()
            host, port = profile["endpoint"].rsplit(":", 1)
            candidates = socket.getaddrinfo(host.strip("[]"), int(port), type=socket.SOCK_DGRAM)
            address = candidates[0][4][0]
            profile["endpoint"] = f"[{address}]:{port}" if ":" in address else f"{address}:{port}"
            lifetime_read, self.lifetime_write = os.pipe()
            try:
                self.process = subprocess.Popen(
                    [sys.executable, __file__, "namespace", self.path],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    pass_fds=(lifetime_read,),
                    env={"PATH": os.environ["PATH"], "HOME": "/tmp",
                         "DATA_DIR": os.environ.get("DATA_DIR", "/data"),
                         "SK_VPN_PARENT_PID": str(os.getpid()),
                         "SK_VPN_PARENT_FD": str(lifetime_read),
                         "SK_VPN_PROBE_URL": PROBE, "PYTHONDONTWRITEBYTECODE": "1"})
            finally:
                os.close(lifetime_read)
            for unused in range(100):
                if self.process.poll() is not None:
                    raise VpnError("namespace_unavailable")
                if os.path.exists(self.path):
                    break
                time.sleep(.05)
            else:
                raise VpnError("namespace_unavailable")
            # The encrypted UDP socket is born in the ordinary app namespace.
            run(["ip", "link", "add", self.interface, "type", "wireguard"])
            run(["ip", "link", "set", self.interface, "netns", str(self.process.pid)])
            self.call("configure", profile=profile, interface=self.interface)
        except VpnError:
            self.close()
            raise
        except Exception:
            self.close()
            raise VpnError("network_setup_failed") from None

    def call(self, operation, **values):
        return rpc(self.path, {"operation": operation, **values}, timeout=920)

    def close(self):
        if self.lifetime_write is not None:
            os.close(self.lifetime_write)
            self.lifetime_write = None
        if self.process is not None and self.process.poll() is None:
            try:
                self.process.wait(timeout=4)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=2)
        # If moving the interface failed, remove only this randomly named device.
        subprocess.run(["ip", "link", "del", self.interface], stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, check=False)
        self.directory.cleanup()


def validate_download_args(args):
    if not isinstance(args, list) or not 10 <= len(args) <= 60 or any(
            not isinstance(value, str) or len(value) > 4096 for value in args):
        raise VpnError("invalid_download")
    if args[-2] != "--":
        raise VpnError("invalid_download")
    parsed = urllib.parse.urlsplit(args[-1])
    if parsed.scheme != "https" or parsed.username or parsed.password or parsed.port or not (
        parsed.hostname in ("fb.watch", "facebook.com", "instagram.com") or
        (parsed.hostname or "").endswith((".facebook.com", ".instagram.com"))):
        raise VpnError("invalid_download")
    flags = {"--no-playlist", "--no-progress", "--newline", "--restrict-filenames",
             "--write-info-json", "--write-description", "--write-thumbnail",
             "--write-comments", "--ignore-config", "--no-cookies", "--no-cookies-from-browser"}
    values = {"--format", "--merge-output-format", "--match-filter", "--max-filesize",
              "--output", "--cookies", "--impersonate"}
    seen = set()
    index = 0
    while index < len(args) - 2:
        flag = args[index]
        if flag in seen:
            raise VpnError("invalid_download")
        seen.add(flag)
        if flag in flags:
            index += 1
            continue
        if flag not in values or index + 1 >= len(args) - 2:
            raise VpnError("invalid_download")
        value = args[index + 1]
        valid = True
        if flag == "--format":
            valid = value == "bestvideo*+bestaudio/best/bestvideo"
        elif flag == "--merge-output-format":
            valid = value == "mp4"
        elif flag == "--match-filter":
            valid = re.fullmatch(r"duration <=\? [1-9][0-9]{0,8}", value)
        elif flag == "--max-filesize":
            valid = value.isdigit() and 0 < int(value) <= 100_000_000_000
        elif flag == "--impersonate":
            valid = re.fullmatch(r"[a-zA-Z0-9_.:-]{1,64}", value)
        elif flag == "--output":
            # Validate the grammar lexically. This privileged broker deliberately
            # has no DAC override and must not inspect Node's mode-0700 data.
            # Only the unprivileged downloader opens the output path.
            root = pathlib.Path(os.path.abspath(os.environ.get("DATA_DIR", "/data")))
            path = pathlib.Path(value)
            valid = (path.name == "source.%(ext)s" and path.parent.parent.name == "work"
                     and path.is_absolute() and os.path.abspath(value) == value
                     and path.parent.parent.is_relative_to(root))
            try:
                uuid.UUID(path.parent.name)
            except ValueError:
                valid = False
        elif flag == "--cookies":
            path = pathlib.Path(value)
            valid = path.name == "cookies.txt" and path.parent.name.startswith("social-knowledge-cookies-") and path.parent.parent == pathlib.Path("/tmp")
        if not valid:
            raise VpnError("invalid_download")
        index += 2
    if not {"--no-playlist", "--ignore-config", "--output", "--format"}.issubset(seen):
        raise VpnError("invalid_download")
    return args


class NamespaceWorker:
    def __init__(self):
        self.processes = set()
        self.lock = threading.Lock()
        self.dns = []
        self.configured = False
        self.epoch = None

    def cancel(self):
        with self.lock:
            self.epoch = None
            for process in self.processes:
                if process.poll() is None:
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
        return {}

    def dispatch(self, request):
        operation = request.get("operation")
        if operation == "configure":
            if self.configured:
                raise VpnError("already_configured")
            profile = validate_profile(request.get("profile"))
            interface = request.get("interface", "")
            if not re.fullmatch(r"sk[a-f0-9]{10}", interface):
                raise VpnError("invalid_request")
            lines = ["[Interface]", "PrivateKey=" + profile["privateKey"], "[Peer]",
                     "PublicKey=" + profile["publicKey"], "Endpoint=" + profile["endpoint"],
                     "AllowedIPs=" + ",".join(profile["allowedIps"]),
                     "PersistentKeepalive=" + str(profile.get("persistentKeepalive", 25))]
            if profile.get("presharedKey"):
                lines.append("PresharedKey=" + profile["presharedKey"])
            run(["wg", "setconf", interface, "/dev/stdin"], "\n".join(lines) + "\n")
            run(["ip", "link", "set", "lo", "up"])
            for address in profile["addresses"]:
                run(["ip", "address", "add", address, "dev", interface])
            run(["ip", "link", "set", interface, "mtu", str(profile.get("mtu", 1420)), "up"])
            run(["ip", "route", "add", "default", "dev", interface])
            if "::/0" in profile["allowedIps"]:
                run(["ip", "-6", "route", "add", "default", "dev", interface])
            self.dns = start_dns(profile["dns"])
            self.configured = True
            return {}
        if operation == "cancel":
            return self.cancel()
        if operation == "resume":
            with self.lock:
                self.epoch = request.get("generation")
            return {}
        if not self.configured:
            raise VpnError("vpn_unavailable")
        if operation == "probe":
            try:
                # Ignore HTTP_PROXY/HTTPS_PROXY inherited from operator environments.
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                with opener.open(PROBE, timeout=4) as response:
                    payload = json.loads(response.read(2048))
                address = str(ipaddress.ip_address(payload["ip"]))
                return {"exitIp": address}
            except Exception:
                raise VpnError("vpn_unavailable") from None
        if operation == "download":
            args = validate_download_args(request.get("args"))
            with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as errors:
                with self.lock:
                    if self.epoch is None or request.get("generation") != self.epoch:
                        raise VpnError("vpn_unavailable")
                    process = subprocess.Popen(
                        unprivileged(["yt-dlp", *args]), stdout=output, stderr=errors,
                        env={"PATH": os.environ["PATH"], "HOME": "/tmp", "LANG": "C.UTF-8"},
                        start_new_session=True)
                    self.processes.add(process)
                try:
                    try:
                        process.wait(timeout=900)
                    except subprocess.TimeoutExpired:
                        os.killpg(process.pid, signal.SIGKILL)
                        process.wait(timeout=5)
                    output.seek(0)
                    errors.seek(0)
                    return {"returncode": process.returncode,
                            "stdout": output.read(16384).decode(errors="replace"),
                            "stderr": errors.read(16384).decode(errors="replace")}
                finally:
                    with self.lock:
                        self.processes.discard(process)
        raise VpnError("invalid_request")


def host_supported():
    interface = "sk" + uuid.uuid4().hex[:10]
    created = False
    try:
        capabilities = next(line.split()[1] for line in
                            pathlib.Path("/proc/self/status").read_text().splitlines()
                            if line.startswith("CapEff:"))
        if any(not (int(capabilities, 16) & (1 << bit)) for bit in (5, 6, 7, 10, 12, 21)):
            return False
        resolvers = [line.split()[1] for line in pathlib.Path("/etc/resolv.conf").read_text().splitlines()
                     if line.split() and line.split()[0] == "nameserver"]
        if not resolvers or any(not ipaddress.ip_address(value).is_loopback or
                                ipaddress.ip_address(value).version != 4 for value in resolvers):
            return False
        run(["unshare", "--net", "--", "true"])
        run(["ip", "link", "add", interface, "type", "wireguard"])
        created = True
        return True
    except Exception:
        return False
    finally:
        if created:
            subprocess.run(["ip", "link", "del", interface], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, check=False)


class Broker:
    def __init__(self, check_host=True):
        self.available = host_supported() if check_host else True
        self.active = None
        self.profile = None
        self.ready = False
        self.exit_ip = None
        self.last_test = None
        self.error = None if self.available else "vpn_setup_required"
        self.lock = threading.RLock()
        self.control_lock = threading.RLock()
        self.generation = 0
        self.stopping = threading.Event()
        threading.Thread(target=self.watch, daemon=True).start()

    def status(self):
        return {"available": self.available, "ready": self.ready, "exitIp": self.exit_ip,
                "lastTestAt": self.last_test, "error": self.error,
                "generation": self.generation}

    def watch(self):
        while not self.stopping.wait(15):
            with self.lock:
                active = self.active
                generation = self.generation
            if active is None:
                continue
            try:
                result = active.call("probe")
                error = None
            except Exception:
                result = None
                error = "vpn_unavailable"
            with self.lock:
                if self.generation == generation:
                    if not result:
                        self.generation += 1
                    try:
                        if result:
                            active.call("resume", generation=self.generation)
                        else:
                            active.call("cancel")
                    except Exception:
                        result = None
                    self.ready = result is not None
                    self.error = error
                    if result:
                        self.exit_ip = result["exitIp"]
                        self.last_test = time.time()

    def dispatch(self, request):
        operation = request.get("operation")
        if operation in ("test", "activate") and not self.available:
            raise VpnError("vpn_setup_required")
        if operation == "status":
            with self.lock:
                return self.status()
        if operation == "test":
            profile = validate_profile(request.get("profile"))
            with self.control_lock:
                with self.lock:
                    previous_profile = self.profile
                    previous = self.active
                if previous is not None and profile == previous_profile:
                    try:
                        result = previous.call("probe")
                    except Exception:
                        with self.lock:
                            self.ready = False
                            self.generation += 1
                            previous.call("cancel")
                        raise VpnError("vpn_unavailable") from None
                    with self.lock:
                        self.generation += 1
                        previous.call("resume", generation=self.generation)
                        self.ready = True
                        self.exit_ip = result["exitIp"]
                        self.last_test = time.time()
                        self.error = None
                    return result
                # A provider may bind one peer identity to one endpoint. Do not
                # run two namespaces with the same identity at once while testing.
                self.clear_active()
                candidate = None
                try:
                    candidate = Namespace(profile)
                    return candidate.call("probe")
                finally:
                    if candidate:
                        candidate.close()
                    if previous_profile is not None:
                        self.activate(previous_profile)
        if operation == "activate":
            with self.control_lock:
                return self.activate(validate_profile(request.get("profile")))
        if operation == "disable":
            with self.control_lock:
                self.clear_active()
                with self.lock:
                    return self.status()
        if operation == "cancel":
            with self.lock:
                self.generation += 1
                self.ready = False
                if self.active:
                    self.active.call("cancel")
                return self.status()
        if operation == "download":
            with self.lock:
                if not self.active or not self.ready or request.get("generation") != self.generation:
                    raise VpnError("vpn_unavailable")
                active = self.active
                generation = self.generation
            result = active.call("download", args=request.get("args"), generation=generation)
            if result["returncode"] != 0:
                try:
                    active.call("probe")
                except Exception:
                    with self.lock:
                        if generation == self.generation:
                            self.ready = False
                            self.error = "vpn_unavailable"
                            self.generation += 1
                            active.call("cancel")
                    raise VpnError("vpn_unavailable") from None
            with self.lock:
                if not self.ready or self.generation != generation:
                    raise VpnError("vpn_unavailable")
            return result
        raise VpnError("invalid_request")

    def clear_active(self):
        with self.lock:
            previous = self.active
            self.active = None
            self.profile = None
            self.ready = False
            self.exit_ip = None
            self.generation += 1
        if previous:
            previous.close()

    def activate(self, profile):
        self.clear_active()
        candidate = Namespace(profile)
        try:
            result = candidate.call("probe")
        except Exception:
            candidate.close()
            raise
        with self.lock:
            self.active = candidate
            self.profile = profile
            self.generation += 1
            candidate.call("resume", generation=self.generation)
            self.ready = True
            self.exit_ip = result["exitIp"]
            self.last_test = time.time()
            self.error = None
            return self.status()

    def close(self):
        self.stopping.set()
        with self.lock:
            if self.active:
                self.active.close()


def serve(path, worker, owner=None):
    class Handler(socketserver.StreamRequestHandler):
        def handle(self):
            self.request.settimeout(925)
            try:
                line = self.rfile.readline(MAX_MESSAGE + 1)
                if len(line) > MAX_MESSAGE or not line.endswith(b"\n"):
                    raise VpnError("invalid_request")
                request = json.loads(line)
                if not isinstance(request, dict):
                    raise VpnError("invalid_request")
                result = worker.dispatch(request)
                response = {"ok": True, "result": result}
            except VpnError as error:
                response = {"ok": False, "error": str(error), "errorType": error.error_type}
            except PermissionError:
                response = {"ok": False, "error": "supervisor_permissions_required", "errorType": "PermissionError"}
            except Exception as error:
                # Error class only: never exception messages, paths, arguments,
                # stderr, profile fields, or tracebacks across the broker boundary.
                category = type(error).__name__
                response = {"ok": False, "error": "supervisor_unavailable",
                            "errorType": category if re.fullmatch(r"[A-Za-z_]{1,80}", category) else "InternalError"}
            try:
                self.wfile.write(json.dumps(response).encode() + b"\n")
            except OSError:
                pass

    class Server(socketserver.ThreadingUnixStreamServer):
        daemon_threads = True

    server = Server(path, Handler)
    os.chmod(path, 0o600)
    if owner is not None:
        # The supervisor owns this file. Its startup supplementary group permits
        # changing only the socket group without granting CAP_CHOWN.
        os.chown(path, -1, NODE_GID)
        os.chmod(path, 0o660)
    return server


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "namespace":
        if os.getppid() != int(os.environ["SK_VPN_PARENT_PID"]):
            raise VpnError("supervisor_unavailable")
        if LIBC.unshare(0x40000000) != 0:  # CLONE_NEWNET; no mount namespace.
            raise VpnError("namespace_unavailable")
        worker = NamespaceWorker()
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
        def watch_parent():
            # PR_SET_PDEATHSIG tracks the *creating thread*, which is a short
            # RPC handler here. A pipe instead tracks the supervisor process.
            descriptor = int(os.environ["SK_VPN_PARENT_FD"])
            try:
                while os.read(descriptor, 1):
                    pass
            finally:
                os.close(descriptor)
                os.kill(os.getpid(), signal.SIGTERM)
        threading.Thread(target=watch_parent, daemon=True).start()
        try:
            serve(sys.argv[2], worker).serve_forever()
        finally:
            worker.cancel()
        return
    if os.getuid() != 0:
        raise VpnError("supervisor_permissions_required")
    os.setgroups([NODE_GID])
    if os.path.exists(SOCKET):
        os.unlink(SOCKET)
    broker = Broker()
    server = serve(SOCKET, broker, NODE_UID)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    application = subprocess.Popen(unprivileged(["node", "/app/dist/index.js"]))

    def stop(*_):
        if application.poll() is None:
            application.terminate()
        broker.close()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        sys.exit(application.wait())
    finally:
        broker.close()
        server.shutdown()
        server.server_close()
        if os.path.exists(SOCKET):
            os.unlink(SOCKET)


if __name__ == "__main__":
    try:
        main()
    except VpnError as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
