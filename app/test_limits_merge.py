import json
import os
import subprocess
import sys
import tempfile
import unittest

APP = os.path.dirname(os.path.abspath(__file__))

# limits.py runs on import, so each case is a fresh interpreter with the network call replaced.
RUNNER = """
import email.message, runpy, sys, urllib.error, urllib.request
sys.path.insert(0, %r)
def refuse(req, timeout=None):
    h = email.message.Message()
    h["anthropic-ratelimit-unified-7d-utilization"] = "0.42"
    h["anthropic-ratelimit-unified-7d-reset"] = "1900500000"
    raise urllib.error.HTTPError(req.full_url, 429, "limited", h, None)
urllib.request.urlopen = refuse
runpy.run_path(%r, run_name="__main__")
""" % (APP, os.path.join(APP, "limits.py"))


def run_script(args, home, code=None):
    env = {**os.environ, "CLAUDE_ACCOUNTS_HOME": home}
    cmd = [sys.executable, "-c", code] if code else [sys.executable, *args]
    return subprocess.run(cmd, env=env, capture_output=True, text=True, cwd=home)


def make_home(accounts, tokens="", limits=None, **extra):
    home = tempfile.mkdtemp()
    with open(os.path.join(home, "accounts.json"), "w") as f:
        json.dump({"accounts": accounts, **extra}, f)
    with open(os.path.join(home, "tokens.env"), "w") as f:
        f.write(tokens)
    os.makedirs(os.path.join(home, "state"))
    if limits is not None:
        with open(os.path.join(home, "state/limits.json"), "w") as f:
            f.write(limits)
    return home


class Limits(unittest.TestCase):
    def test_a_half_written_limits_file_does_not_crash_it(self):
        home = make_home({"default": {}}, limits='{"default": {"five": 1, "sev')
        r = run_script([os.path.join(APP, "limits.py")], home)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout), {})

    def test_the_desktop_numbers_of_a_failed_probe_are_not_shown_as_fresh(self):
        import time
        now = int(time.time() * 1000)
        entry = {"five": 3, "seven": 9, "at": now, "okAt": now - 5000, "error": "HTTP 529"}
        home = make_home({"default": {}}, limits=json.dumps({"default": entry}))
        r = run_script([os.path.join(APP, "limits.py")], home)
        self.assertEqual(json.loads(r.stdout), {})
        entry.pop("error")
        entry.pop("okAt")
        home = make_home({"default": {}}, limits=json.dumps({"default": entry}))
        out = json.loads(run_script([os.path.join(APP, "limits.py")], home).stdout)
        self.assertEqual(out["default"]["seven"], 9)

    def test_a_plan_without_a_five_hour_window_keeps_its_weekly_numbers(self):
        home = make_home({"ultra": {"tokenKey": "CC_TOKEN_ULTRA"}}, tokens="CC_TOKEN_ULTRA=fake\n", envFile=os.path.join(tempfile.mkdtemp(), "tok.env"))
        with open(json.load(open(os.path.join(home, "accounts.json")))["envFile"], "w") as f:
            f.write("CC_TOKEN_ULTRA=fake\n")
        r = run_script(None, home, code=RUNNER)
        self.assertEqual(r.returncode, 0, r.stderr)
        got = json.loads(r.stdout)["ultra"]
        self.assertNotIn("error", got)
        self.assertEqual(got["seven"], 42.0)
        self.assertIsNone(got["five"])


class MergeSessions(unittest.TestCase):
    def test_a_missing_store_folder_is_created_instead_of_crashing(self):
        root = tempfile.mkdtemp()
        src = os.path.join(root, "login-a")
        os.makedirs(src)
        with open(os.path.join(src, "local_abc.json"), "w") as f:
            f.write("{}")
        home = make_home({"default": {}}, sessionStore="shared", mergeFrom={"login-a": "A"})
        env = {**os.environ, "CLAUDE_ACCOUNTS_HOME": home, "CC_SESSIONS_ROOT": root}
        r = subprocess.run([sys.executable, os.path.join(APP, "merge_sessions.py")], env=env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(os.path.exists(os.path.join(root, "shared", "local_abc.json")))


if __name__ == "__main__":
    unittest.main()
