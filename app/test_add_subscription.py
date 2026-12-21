import json
import os
import stat
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(__file__))
import add_subscription as a
import config

# What `claude setup-token` writes to its terminal around the sign-in link, trimmed from real runs.
CLI_2_1_330 = ("\x1b[38;5;246m(c to copy)\x1b[39m\r\r\n\r\r\n\x1b]8;id=1ubqwxv;https://claude.ai/oauth/authorize?Iy5ZvNcPbx9YPBx"
               "\x07\x1b[38;5;246mhttps://claude.ai/oauth/authorize?Iy5ZvNcPbx9YPBx\x1b[39m\x1b]8;;\x07\r\r\n")
CLI_OLDER = ("Browser didn't open? Use the url below to sign in (c to copy)\r\n\r\n"
             "https://claude.com/cai/oauth/authorize?code=true&client_id=abc&scope=user%3Ainference&state=xyz\r\n")


def link_from(output):
    r, w = os.pipe()
    os.write(w, output.encode())
    os.close(w)
    try:
        url, _ = a.read_until(r, a.URL, 2)
    finally:
        os.close(r)
    return url


class SignInLink(unittest.TestCase):
    def test_short_link_of_current_cli_is_found(self):
        self.assertEqual(link_from(CLI_2_1_330), "https://claude.ai/oauth/authorize?Iy5ZvNcPbx9YPBx")

    def test_full_link_of_older_cli_is_found(self):
        self.assertEqual(link_from(CLI_OLDER),
                         "https://claude.com/cai/oauth/authorize?code=true&client_id=abc&scope=user%3Ainference&state=xyz")

    def test_no_link_in_output_gives_none(self):
        self.assertIsNone(link_from("Welcome to Claude Code\r\nOpening browser to sign in\r\n"))


def feed(chunks, gap=0.8, close=False):
    """A pipe that delivers the chunks one after another, like a terminal printing in pieces."""
    r, w = os.pipe()

    def run():
        for c in chunks:
            os.write(w, c.encode())
            time.sleep(gap)
        if close:
            os.close(w)
    threading.Thread(target=run, daemon=True).start()
    return r


FULL_TOKEN = "sk-ant-oat01-" + "A1b2C3d4" * 6


class PartialOutput(unittest.TestCase):
    def test_token_cut_off_by_a_read_boundary_is_not_returned_short(self):
        r = feed([FULL_TOKEN[:45], FULL_TOKEN[45:] + "\r\n"])
        token, _ = a.read_until(r, a.TOKEN, 5)
        self.assertEqual(token, FULL_TOKEN)

    def test_link_cut_off_by_a_read_boundary_is_not_returned_short(self):
        link = "https://claude.ai/oauth/authorize?Iy5ZvNcPbx9YPBx"
        r = feed([link[:40], link[40:] + "\r\n"])
        url, _ = a.read_until(r, a.URL, 5)
        self.assertEqual(url, link)

    def test_unfinished_token_times_out_instead_of_being_returned(self):
        r = feed([FULL_TOKEN[:45]], gap=3)
        token, _ = a.read_until(r, a.TOKEN, 2)
        self.assertIsNone(token)

    def test_token_at_the_very_end_counts_once_the_terminal_closes(self):
        r = feed([FULL_TOKEN], gap=0.2, close=True)
        token, _ = a.read_until(r, a.TOKEN, 5)
        self.assertEqual(token, FULL_TOKEN)


class Names(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        for attr, val in (("HOME_DIR", self.dir), ("ACCOUNTS", os.path.join(self.dir, "accounts.json")),
                          ("STATE", os.path.join(self.dir, "state"))):
            p = mock.patch.object(config, attr, val)
            p.start()
            self.addCleanup(p.stop)
        p = mock.patch.object(a, "LOG", os.path.join(self.dir, "state", "add_subscription.log"))
        p.start()
        self.addCleanup(p.stop)
        self.cfg = {"accounts": {"default": {}, "cr": {"tokenKey": "CC_TOKEN_CR", "label": "CR"},
                                  "pers": {"tokenKey": "CC_TOKEN_PERSONAL"}}}
        with open(config.ACCOUNTS, "w") as f:
            json.dump(self.cfg, f)
        with open(os.path.join(self.dir, "tokens.env"), "w") as f:
            f.write("CC_TOKEN_CR=old-cr-token\n")
        self.tokens = os.path.join(self.dir, "tokens.env")

    def test_a_taken_reserved_or_colliding_key_is_refused(self):
        for name, key in (("Pers!", "pers"), ("CR!", "cr"), ("Default", "default"), ("auto", "auto")):
            # a key that is free in tokens.env, so only the account/reserved check can refuse it
            self.assertTrue(a.key_problem(name, key, self.cfg, f"CC_TOKEN_{key.upper()}X", set()), name)
        self.assertIsNone(a.key_problem("Work", "work", self.cfg, "CC_TOKEN_WORK", set()))

    def test_an_existing_token_key_is_not_overwritten(self):
        self.assertTrue(a.key_problem("Orphan", "orphan", self.cfg, "CC_TOKEN_ORPHAN", {"CC_TOKEN_ORPHAN"}))

    def test_a_non_latin_name_collides_on_the_generic_key_only_when_it_is_taken(self):
        key = "sub"
        self.assertIsNone(a.key_problem("Работа", key, self.cfg, "CC_TOKEN_SUB", set()))
        self.cfg["accounts"]["sub"] = {"tokenKey": "CC_TOKEN_SUB"}
        self.assertTrue(a.key_problem("Другая", key, self.cfg, "CC_TOKEN_SUB", set()))

    def app_takes(self, key, ok=True):
        """A stand-in for the app: takes the drop file as soon as it appears and, if ok, adds the key to tokens.enc."""
        drop = os.path.join(config.incoming_dir(), key)

        def run():
            for _ in range(200):
                if os.path.exists(drop):
                    if ok:
                        enc = os.path.join(self.dir, "tokens.enc")
                        cur = json.load(open(enc)) if os.path.exists(enc) else {}
                        cur[key] = "ciphertext"
                        json.dump(cur, open(enc, "w"))
                    os.unlink(drop)
                    return
                time.sleep(0.02)
        t = threading.Thread(target=run, daemon=True)
        t.start()
        return t

    def drop_files(self):
        d = config.incoming_dir()
        return sorted(os.listdir(d)) if os.path.isdir(d) else []

    def test_store_hands_the_token_to_the_app_and_adds_the_account(self):
        # tokens.env of an unmigrated setup is not where a new token goes
        t = self.app_takes("CC_TOKEN_WORK")
        a.store(config.load(), "work", "Work", "Pro", "CC_TOKEN_WORK", FULL_TOKEN, wait=5)
        t.join()
        accounts = config.load()["accounts"]
        self.assertEqual(accounts["work"]["tokenKey"], "CC_TOKEN_WORK")
        self.assertEqual(accounts["cr"], self.cfg["accounts"]["cr"])
        self.assertEqual(open(self.tokens).read(), "CC_TOKEN_CR=old-cr-token\n")
        self.assertEqual(self.drop_files(), [])

    def test_the_drop_file_is_private_while_it_waits(self):
        seen = {}

        def watch():
            drop = os.path.join(config.incoming_dir(), "CC_TOKEN_WORK")
            for _ in range(200):
                if os.path.exists(drop):
                    seen["file"] = stat.S_IMODE(os.stat(drop).st_mode)
                    seen["dir"] = stat.S_IMODE(os.stat(config.incoming_dir()).st_mode)
                    seen["content"] = open(drop).read()
                    os.unlink(drop)
                    return
                time.sleep(0.02)
        t = threading.Thread(target=watch, daemon=True)
        t.start()
        with self.assertRaises(ValueError):  # nothing adds the key to tokens.enc: the point here is the drop file
            a.drop_token("CC_TOKEN_WORK", FULL_TOKEN, wait=5)
        t.join()
        self.assertEqual((seen["file"], seen["dir"], seen["content"]), (0o600, 0o700, FULL_TOKEN))

    def test_when_the_app_does_not_take_it_the_drop_file_is_removed_and_nothing_is_added(self):
        before = open(config.ACCOUNTS).read()
        with self.assertRaises(ValueError) as cm:
            a.store(config.load(), "work", "Work", "Pro", "CC_TOKEN_WORK", FULL_TOKEN, wait=0.5)
        self.assertIn("running", str(cm.exception))
        self.assertEqual(self.drop_files(), [])
        self.assertEqual(open(config.ACCOUNTS).read(), before)
        self.assertFalse(os.path.exists(os.path.join(self.dir, "tokens.enc")))
        self.assertNotIn(FULL_TOKEN, str(cm.exception))

    def test_a_drop_file_the_app_took_without_storing_adds_no_account(self):
        before = open(config.ACCOUNTS).read()
        t = self.app_takes("CC_TOKEN_WORK", ok=False)
        with self.assertRaises(ValueError):
            a.store(config.load(), "work", "Work", "Pro", "CC_TOKEN_WORK", FULL_TOKEN, wait=5)
        t.join()
        self.assertEqual(open(config.ACCOUNTS).read(), before)

    def test_a_key_in_the_store_or_waiting_to_be_stored_is_taken(self):
        with open(os.path.join(self.dir, "tokens.enc"), "w") as f:
            json.dump({"CC_TOKEN_STORED": "ciphertext"}, f)
        os.makedirs(config.incoming_dir())
        open(os.path.join(config.incoming_dir(), "CC_TOKEN_WAITING"), "w").close()
        keys = config.token_keys(config.load())
        for key in ("stored", "waiting"):
            self.assertTrue(a.key_problem(key, key, self.cfg, f"CC_TOKEN_{key.upper()}", keys), key)

    def test_store_refuses_a_duplicate_and_changes_nothing(self):
        before = open(config.ACCOUNTS).read()
        with open(os.path.join(self.dir, "tokens.enc"), "w") as f:
            json.dump({"CC_TOKEN_STORED": "ciphertext"}, f)
        for key in ("stored", "cr"):
            t = self.app_takes(f"CC_TOKEN_{key.upper()}")  # would make a wrongly accepted token succeed
            with self.assertRaises(ValueError):
                a.store(config.load(), key, key, "Pro", f"CC_TOKEN_{key.upper()}", FULL_TOKEN, wait=1)
            t.join()
        self.assertEqual(open(config.ACCOUNTS).read(), before)

    def test_with_an_envfile_the_token_goes_to_that_file_as_before(self):
        own = os.path.join(self.dir, "mine.env")
        with open(own, "w") as f:
            f.write("CC_TOKEN_CR=old-cr-token\n")
        self.cfg["envFile"] = own
        with open(config.ACCOUNTS, "w") as f:
            json.dump(self.cfg, f)
        a.store(config.load(), "work", "Work", "Pro", "CC_TOKEN_WORK", FULL_TOKEN)
        text = open(own).read()
        self.assertIn(f"CC_TOKEN_WORK={FULL_TOKEN}", text)
        self.assertIn("CC_TOKEN_CR=old-cr-token", text)
        self.assertEqual(stat.S_IMODE(os.stat(own).st_mode), 0o600)
        self.assertEqual(self.drop_files(), [])
        self.assertEqual(config.load()["accounts"]["work"]["tokenKey"], "CC_TOKEN_WORK")

    def test_the_log_masks_the_pasted_code_and_the_token(self):
        code = "ZQ9xv-ONE-TIME-CODE-4711#state77"
        a.log(f"Paste code here> {code}\r\nOAuth error {FULL_TOKEN}", typed=[code])
        text = open(a.LOG).read()
        self.assertNotIn(code, text)
        self.assertNotIn(FULL_TOKEN, text)
        self.assertEqual(stat.S_IMODE(os.stat(a.LOG).st_mode), 0o600)

    def test_an_existing_world_readable_log_is_tightened_to_600(self):
        os.makedirs(os.path.dirname(a.LOG), exist_ok=True)
        with open(a.LOG, "w") as f:
            f.write("old\n")
        os.chmod(a.LOG, 0o644)
        a.log("next write")
        self.assertEqual(stat.S_IMODE(os.stat(a.LOG).st_mode), 0o600)
        self.assertIn("old", open(a.LOG).read())


if __name__ == "__main__":
    unittest.main()
