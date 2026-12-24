"""Fail closed before starting a rehearsal if a compose merge leaks station state."""
import json
import sys

config = json.load(sys.stdin)
services = config["services"]
ports = [(name, p.get("host_ip"), str(p["published"])) for name, service in services.items()
         for p in service.get("ports", [])]
api = services["api"]["environment"]
checks = {
    "project": config["name"] == "rk-rehearsal",
    "services": set(services) == {"api", "studio", "listener", "liquidsoap", "icecast",
                                  "postgres", "caddy", "volume-init"},
    "loopback": ports == [("caddy", "127.0.0.1", "8787")],
    "database": api["DATABASE_URL"].startswith("postgres://rehearsal:")
                and api["DATABASE_URL"].endswith("@postgres:5432/rehearsal"),
    "storage": api["RECORDINGS_STORAGE"] == "local"
               and all(not key.startswith(("R2_", "AWS_", "RESTIC_", "ALERT_WEBHOOK")) for key in api),
    "volumes": all(v["name"].startswith("rk-rehearsal_") and not v.get("external")
                   for v in config["volumes"].values()),
    "binds": all(v.get("read_only") and "backup-secrets" not in v["source"]
                 for service in services.values() for v in service.get("volumes", [])
                 if v["type"] == "bind"),
}
for name, ok in checks.items():
    if not ok:
        sys.exit(f"Unsafe rehearsal configuration ({name}). Stopped.")
print("Isolated rehearsal checked. Only 127.0.0.1:8787 is published.")
