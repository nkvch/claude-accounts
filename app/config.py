"""Where the user's accounts, tokens and state live: ~/.claude-accounts, or $CLAUDE_ACCOUNTS_HOME.

accounts.json there lists the subscriptions; tokens sit in tokens.enc, encrypted by the app (only its
main process can read them; here only the key names are visible), or in the dotenv file that accounts.json
`envFile` names; state/ holds logs, overrides, the last limits and incoming/ (new tokens on their way
into tokens.enc).
"""
import json
import os
import tempfile

HOME_DIR = os.environ.get("CLAUDE_ACCOUNTS_HOME") or os.path.expanduser("~/.claude-accounts")
ACCOUNTS = os.path.join(HOME_DIR, "accounts.json")
STATE = os.path.join(HOME_DIR, "state")


def load():
    return json.load(open(ACCOUNTS))


def env_file(cfg=None):
    """The dotenv file of a setup that names one in accounts.json `envFile`, else None."""
    f = (cfg or load()).get("envFile")
    return os.path.abspath(os.path.expanduser(f)) if f else None


def incoming_dir():
    return os.path.join(STATE, "incoming")


def _dotenv_keys(path):
    try:
        with open(path, encoding="utf-8") as f:
            return {line.split("=", 1)[0] for line in f if "=" in line}
    except OSError:
        return set()


def enc_keys():
    """Key names in tokens.enc (the values are ciphertext only the app can open)."""
    try:
        with open(os.path.join(HOME_DIR, "tokens.enc"), encoding="utf-8") as f:
            enc = json.load(f)
    except FileNotFoundError:
        return set()
    if not isinstance(enc, dict):
        raise ValueError("tokens.enc is not a JSON object")
    return set(enc)


def token_keys(cfg):
    """Names (never values) of the tokens that exist or are about to: the envFile's keys, or the keys of
    tokens.enc, tokens.env (not yet migrated) and the drop files waiting in state/incoming."""
    dotenv = env_file(cfg)
    if dotenv:
        return _dotenv_keys(dotenv)
    keys = _dotenv_keys(os.path.join(HOME_DIR, "tokens.env")) | enc_keys()
    try:
        keys |= {n for n in os.listdir(incoming_dir()) if not n.startswith(".")}
    except OSError:
        pass
    return keys


def write_atomic(path, text, mode=None):
    """Write next to `path`, then rename over it: a reader never sees half a file, a crash never
    leaves it truncated. Keeps the mode of the file it replaces (a symlink is followed) unless `mode` is given."""
    target = os.path.realpath(path)
    if mode is None:
        try:
            mode = os.stat(target).st_mode & 0o7777
        except OSError:
            mode = 0o644
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(target), prefix=f".{os.path.basename(target)}.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.chmod(tmp, mode)
        os.replace(tmp, target)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise
