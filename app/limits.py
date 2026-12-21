"""Print the 5h / 7d usage of every token account in accounts.json as JSON.

One 1-token Haiku request per account; the numbers come from the response's
rate-limit headers. Tokens are read from the config's dotenv file (accounts.json `envFile`) and never printed. Tokens kept in
tokens.enc cannot be read here (only the app can); for those the app's own numbers from state/limits.json are used.
"""
import json
import os
import time
import urllib.error
import urllib.request

import config

ENV_FILE = config.env_file()


def env_value(key):
    if not ENV_FILE:
        return None
    try:
        for line in open(ENV_FILE):
            if line.startswith(key + "="):
                return line[len(key) + 1:].strip().strip("'\"")
    except OSError:
        pass
    return None


def probe(token):
    req = urllib.request.Request(
        "https://api.anthropic.com/v1/messages",
        data=json.dumps({
            "model": "claude-haiku-5-5", "max_tokens": 1,
            "system": "You are Claude Code, Anthropic's official CLI for Claude.",
            "messages": [{"role": "user", "content": "hi"}],
        }).encode(),
        headers={
            "Authorization": f"Bearer {token}",
            "anthropic-beta": "claude-code-20250219,oauth-2025-04-20",
            "anthropic-version": "2023-06-01",
            "x-app": "cli",
            "content-type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            h = r.headers
    except urllib.error.HTTPError as e:
        h = e.headers
        # Ultra plans have no 5-hour window: only the weekly headers tell a limit answer from a failure.
        if not h.get("anthropic-ratelimit-unified-7d-utilization"):
            return {"error": f"HTTP {e.code}"}
    except Exception as e:  # network down, timeout
        return {"error": type(e).__name__}

    def pct(name):
        v = h.get(f"anthropic-ratelimit-unified-{name}-utilization")
        return round(float(v) * 100, 1) if v else None

    def reset(name):
        v = h.get(f"anthropic-ratelimit-unified-{name}-reset")
        return int(v) * 1000 if v else None

    return {"five": pct("5h"), "seven": pct("7d"), "fiveReset": reset("5h"), "sevenReset": reset("7d")}


accounts = config.load()["accounts"]
out = {}
for name, acct in accounts.items():
    token = env_value(acct["tokenKey"]) if acct.get("tokenKey") else None
    if token:
        out[name] = {"label": acct.get("label", name), **probe(token)}
# The desktop login has no token here, and tokens.enc is the app's alone: the app's hook probes them all
# (logic.js refreshLimits, every 10 minutes); take its numbers while they are fresh.
LIMITS = os.path.join(config.STATE, "limits.json")
def read_limits():
    try:
        with open(LIMITS, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):  # missing, or caught while the hook is rewriting it
        return {}
    return data if isinstance(data, dict) else {}


# An entry with `error` is a failed probe that only keeps the last good numbers for display (logic.js).
limits = read_limits()
for name, acct in accounts.items():
    if name in out or not (name == "default" or acct.get("tokenKey")):
        continue
    entry = limits.get(name)
    if isinstance(entry, dict) and not entry.get("error") and entry.get("seven") is not None and time.time() * 1000 - entry.get("at", 0) < 30 * 60 * 1000:
        out[name] = {"label": acct.get("label", "Desktop login" if name == "default" else name), **{k: entry.get(k) for k in ("five", "seven", "fiveReset", "sevenReset")}}
print(json.dumps(out))
