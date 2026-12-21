"""Add a Claude subscription to cc-accounts without a terminal.

Native macOS dialogs ask for a name, the plan and where to sign in (a Chrome profile, the
default browser, or a copied link for any browser); the official `claude setup-token` runs in
a pseudo-terminal, its sign-in link opens there, the code the page shows goes back through a
dialog, and the long-lived token it prints is handed to the app as a drop file state/incoming/CC_TOKEN_<NAME>
(the app encrypts it into tokens.enc and removes the file; this script cannot write the store itself, so the app
must be running), or, when accounts.json names an `envFile`, written to that dotenv file (never printed). The
account is then added to accounts.json (see config.py). Prints only status lines.
"""
import fcntl
import glob
import json
import os
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import termios
import time

import config

HOME = os.path.expanduser("~")
CHROME_STATE = f"{HOME}/Library/Application Support/Google/Chrome/Local State"
# What the dialog lists -> (plan name kept in accounts.json, times Pro usage per week). The pane prints
# the size next to the name itself ("Max · 5x"), so the name never carries it.
PLANS = {"Pro": ("Pro", 1), "Max 5x": ("Max", 5), "Team Premium": ("Team Premium", 6.25),
         "Ultra": ("Ultra", 10), "Max 20x": ("Max", 20)}
DEFAULT_BROWSER = "Default browser"
COPY_LINK = "Copy the link (I'll open it in any browser)"
LOG = os.path.join(config.STATE, "add_subscription.log")
DROP_WAIT = 30  # seconds the app gets to take the drop file
TOKEN = re.compile(r"sk-ant-oat01-[A-Za-z0-9_-]{20,}")
# Older CLIs print the full authorize link on claude.com/cai; 2.1.330 prints a short one on claude.ai.
URL = re.compile(r"https://(?:claude\.com/cai|claude\.ai)/oauth/authorize\?[^\s\x07\x1b]+")


def osa(script):
    r = subprocess.run(["/usr/bin/osascript", "-e", script], capture_output=True, text=True)
    return r.stdout.strip() if r.returncode == 0 else None


def quoted(s):
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


def ask(prompt):
    return osa(f'display dialog {quoted(prompt)} default answer "" with title "Add subscription"\n'
               'text returned of result')


def choose(prompt, items):
    listed = "{" + ", ".join(quoted(i) for i in items) + "}"
    got = osa(f'choose from list {listed} with prompt {quoted(prompt)} with title "Add subscription"')
    return None if not got or got == "false" else got


def say(text):
    osa(f'display dialog {quoted(text)} buttons {{"OK"}} default button 1 with title "Add subscription"')


def claude_binary():
    found = sorted(glob.glob(f"{HOME}/Library/Application Support/Claude/claude-code/*/*/claude.app/Contents/MacOS/claude"),
                   key=os.path.getmtime)
    return found[-1] if found else None


def chrome_profiles():
    """Chrome's profiles by a readable name; none when Chrome is not installed."""
    try:
        cache = json.load(open(CHROME_STATE))["profile"]["info_cache"]
    except (OSError, ValueError, KeyError):
        return {}
    return {f"Chrome: {v.get('user_name') or v.get('name')} ({v.get('name')})": k for k, v in cache.items()}


def read_until(fd, pattern, timeout, buf=""):
    """Read until `pattern` matches a finished piece of output: a match that touches the end of
    what has arrived may still be growing (a token or link cut off mid-way), so it counts only
    once something follows it or the terminal has closed."""
    end = time.time() + timeout
    closed = False
    while time.time() < end and not closed:
        if select.select([fd], [], [], 0.5)[0]:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                chunk = b""
            if not chunk:
                closed = True
            buf += chunk.decode("utf-8", "replace")
        else:
            continue
        # Colour codes out, line breaks to spaces (the terminal is wide enough not to wrap).
        flat = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", buf).replace("\r", " ").replace("\n", " ")
        m = pattern.search(flat)
        if m and (closed or m.end() < len(flat)):
            return m.group(0), buf
    return None, buf


def log(text, typed=()):
    """What setup-token printed, for a failed run: tokens masked, escape codes out, and anything
    the user typed (the one-time sign-in code, which the terminal echoes back) masked."""
    os.makedirs(os.path.dirname(LOG), exist_ok=True)
    clean = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)", "", text)
    for t in typed:
        if t:
            clean = clean.replace(t, "<typed text masked>")
    clean = TOKEN.sub("sk-ant-oat01-<masked>", re.sub(r"(code_challenge|state)=[^&\s]+", r"\1=…", clean))
    fd = os.open(LOG, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, "a") as fh:
        fh.write(f"--- {time.strftime('%Y-%m-%d %H:%M:%S')}\n{clean}\n")


def reap(pid):
    """End the setup-token child and collect it (no zombie)."""
    try:
        os.kill(pid, signal.SIGTERM)
        for _ in range(20):
            if os.waitpid(pid, os.WNOHANG)[0]:
                return
            time.sleep(0.1)
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
    except OSError:
        pass


def fail(text):
    say(text)
    return 1


def key_problem(name, key, cfg, env_key, token_keys):
    """Why this name cannot become a new account, or None. Nothing is ever overwritten."""
    if key in ("default", "auto"):
        return f"“{key}” is reserved. Pick another name."
    if key in cfg.get("accounts", {}):
        return (f"A subscription with the key “{key}” already exists. Pick a name that differs in letters "
                "or digits (the key is the name in lowercase without spaces and symbols; a name with no "
                "Latin letters needs a Latin one).")
    taken = {a.get("tokenKey") for a in cfg.get("accounts", {}).values()}
    if env_key in taken or env_key in token_keys:
        return f"A token {env_key} already exists. Pick another name; nothing was changed."
    return None


def drop_token(env_key, token, wait=None):
    """Hand the token to the app: a file only this user can read, in a folder only this user can open,
    that the app encrypts into tokens.enc and deletes. Returns once the file is gone and the key is in
    tokens.enc; on timeout the file is removed and ValueError says the app has to be running."""
    wait = DROP_WAIT if wait is None else wait
    folder = config.incoming_dir()
    os.makedirs(folder, mode=0o700, exist_ok=True)
    os.chmod(folder, 0o700)
    final = os.path.join(folder, env_key)
    if os.path.exists(final):
        raise ValueError(f"A token {env_key} is already waiting to be stored. Nothing was changed.")
    tmp = os.path.join(folder, f".{env_key}.{os.getpid()}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(token)
        os.rename(tmp, final)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise
    end = time.time() + wait
    while os.path.exists(final) and time.time() < end:
        time.sleep(0.2)
    if os.path.exists(final):
        try:
            os.unlink(final)
        except FileNotFoundError:
            pass  # the app took it in the last moment: judged by tokens.enc below
        else:
            raise ValueError("The app did not pick the token up within "
                             f"{wait:g} s. Claude Accounts has to be running to store it; nothing was saved. "
                             "Start it and try Add subscription again.")
    if env_key not in config.enc_keys():
        raise ValueError(f"The app took the token {env_key} but did not store it (see state/hook.log). Nothing was added.")


def store(cfg, key, name, plan, env_key, token, wait=None):
    """Write the token, then the account; neither over an existing entry."""
    problem = key_problem(name, key, cfg, env_key, config.token_keys(cfg))
    if problem:
        raise ValueError(problem)
    env_file = config.env_file(cfg)
    if env_file:  # someone's own dotenv file: written as before
        old = open(env_file, encoding="utf-8").read().splitlines() if os.path.exists(env_file) else []
        config.write_atomic(env_file, "\n".join(old + [f"{env_key}={token}"]) + "\n", 0o600)
    else:
        drop_token(env_key, token, wait)
    cfg["accounts"][key] = {
        "label": name, "tokenKey": env_key, "plan": PLANS[plan][0], "proX": PLANS[plan][1],
        "env": {"CLAUDE_CODE_SUBSCRIPTION_TYPE": "pro" if plan == "Pro" else "max"},
    }
    config.write_atomic(config.ACCOUNTS, json.dumps(cfg, indent=2, ensure_ascii=False) + "\n")


def main():
    name = ask("Name for the new subscription (as it should appear in the pane):")
    if not name:
        return print("cancelled")
    key = re.sub(r"[^a-z0-9]+", "", name.lower()) or "sub"
    env_key = f"CC_TOKEN_{key.upper()}"
    try:
        cfg = config.load()
        keys = config.token_keys(cfg)
    except (OSError, ValueError, AttributeError) as e:
        return fail(f"Couldn't read accounts.json or the token store ({e}). Nothing was changed.")
    # Before the sign-in, so nobody walks through it for a name that cannot be used.
    problem = key_problem(name, key, cfg, env_key, keys)
    if problem:
        return fail(problem + " Nothing was changed.")
    plan = choose("Which plan is it?", list(PLANS))
    if not plan:
        return print("cancelled")
    profiles = chrome_profiles()
    where = choose("Where to sign in? Pick the browser (or Chrome profile) logged into this Claude account.",
                   list(profiles) + [DEFAULT_BROWSER, COPY_LINK])
    if not where:
        return print("cancelled")

    claude = claude_binary()
    if not claude:
        return fail("Couldn't find the Claude Code binary of the desktop app.")
    pid, fd = pty.fork()
    if pid == 0:
        try:
            os.environ.update(BROWSER="/usr/bin/true", COLUMNS="1000", LINES="50", TERM="xterm-256color")
            os.execv(claude, [claude, "setup-token"])
        finally:
            os._exit(127)  # exec failed: never run the parent's code in the child
    # A wide terminal, so the 100-character token is printed on one line, not wrapped.
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 1000, 0, 0))
    code = ""
    try:
        url, buf = read_until(fd, URL, 40)
        if not url:
            log(buf)
            return fail("Claude Code did not give a sign-in link. Nothing was changed. What it printed is in "
                        f"{LOG}.")
        if where in profiles:
            subprocess.run(["/usr/bin/open", "-na", "Google Chrome", "--args",
                            f"--profile-directory={profiles[where]}", "--new-window", url])
            prompt = "Sign in on the page that just opened, then paste the code it shows here:"
        elif where == DEFAULT_BROWSER:
            subprocess.run(["/usr/bin/open", url])
            prompt = "Sign in on the page that just opened, then paste the code it shows here:"
        else:
            subprocess.run(["/usr/bin/pbcopy"], input=url.encode())
            prompt = ("The sign-in link is copied. Paste it into the browser where this Claude account is "
                      "signed in, sign in, then paste the code the page shows here:")
        # Not a hidden field: a hidden one shows a long pasted code as a few dots, as if most of it were lost.
        # The code works once, for this sign-in only.
        code = ask(prompt)
        if not code:
            return print("cancelled")
        # Enter goes separately: sent in the same chunk, a long code reads as a paste and the
        # Enter inside it never submits.
        os.write(fd, code.strip().encode())
        time.sleep(0.8)
        os.write(fd, b"\r")
        token, out = read_until(fd, TOKEN, 90)
        if not token:
            log(buf + out, typed=[code, code.strip()])
            if "OAuth error" in out:
                return fail("Claude did not accept that code (it works once and only for the sign-in "
                            "that was just opened). Nothing was changed; try Add subscription again.")
            return fail("No token came back. Nothing was changed. What Claude Code printed is in "
                        f"{LOG} (the token, if any, masked).")
    finally:
        reap(pid)

    try:
        # Read again: the files may have changed while the sign-in took its time.
        store(config.load(), key, name, plan, env_key, token)
    except (OSError, ValueError, AttributeError) as e:
        return fail(f"Couldn't save the subscription: {e}")
    print(f"added {key}")
    say(f"«{name}» added. It shows in the Subscriptions pane in about 20 seconds.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
