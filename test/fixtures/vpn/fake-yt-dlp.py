#!/usr/bin/env python3
"""Synthetic integration executable. Never connects to the submitted social URL."""
import json
import os
import pathlib
import sys
import time
import urllib.request

output = pathlib.Path(sys.argv[sys.argv.index("--output") + 1])
output.parent.joinpath("download.pid").write_text(str(os.getpid()))
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
with opener.open("http://vpn-proof.invalid:8081", timeout=4) as response:
    result = json.load(response)
result["uid"] = os.getuid()
result["secretInherited"] = "SYNTHETIC_APP_SECRET" in os.environ
result["capabilities"] = next(
    line.split()[1] for line in pathlib.Path("/proc/self/status").read_text().splitlines()
    if line.startswith("CapEff:")
)
result["noNewPrivileges"] = next(
    line.split()[1] for line in pathlib.Path("/proc/self/status").read_text().splitlines()
    if line.startswith("NoNewPrivs:")
)
if sys.argv[-1].endswith("/vpn-proof-sleep"):
    time.sleep(120)
print(json.dumps(result), flush=True)
