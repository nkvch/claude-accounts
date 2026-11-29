"""Where the user's accounts, tokens and state live: ~/.claude-accounts, or $CLAUDE_ACCOUNTS_HOME.

accounts.json there lists the subscriptions; tokens sit in a dotenv file (accounts.json
`envFile`, default tokens.env next to it); state/ holds logs, overrides and the last limits.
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
    f = (cfg or load()).get("envFile")
    return os.path.abspath(os.path.expanduser(f)) if f else os.path.join(HOME_DIR, "tokens.env")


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
