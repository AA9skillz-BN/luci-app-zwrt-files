"""Automated regression tests for standalone AA9skillz-BN/luci-app-zwrt-files."""
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NODE = shutil.which("node")
MAKE = shutil.which("make")
UCODE = os.environ.get("UCODE_TEST_BIN") or shutil.which("ucode")
UCODE_LIB = os.environ.get("UCODE_LIB_DIR")


class ZwrtFilesTests(unittest.TestCase):
    def test_package_layout_contracts_and_syntax(self):
        makefile = (ROOT / "Makefile").read_text(encoding="utf-8")
        self.assertIn("PKG_NAME:=luci-app-zwrt-files", makefile)
        self.assertIn("PKG_VERSION:=1.0.0", makefile)
        self.assertIn("PKGARCH:=all", makefile)
        self.assertNotIn("$$f", makefile)

        css = (ROOT / "htdocs/luci-static/resources/view/zwrt-files/overview.css").read_text(encoding="utf-8")
        clean_css = re.sub(r"/\*[\s\S]*?\*/", "", css)
        self.assertEqual(clean_css.count("{"), clean_css.count("}"))
        self.assertIn(':root[data-theme="dark"] .zf2-card', css)

        sh = subprocess.run(["sh", "-n", str(ROOT / "root/www/cgi-bin/zwrt-files-io")], capture_output=True, text=True)
        self.assertEqual(sh.returncode, 0, sh.stderr)

        acl = json.loads((ROOT / "root/usr/share/rpcd/acl.d/luci-app-zwrt-files.json").read_text(encoding="utf-8"))
        self.assertIn("luci-app-zwrt-files", acl)
        self.assertIn("luci-app-zwrt-files-share", acl)
        self.assertIn("luci-app-zwrt-files-disk", acl)

        uc = (ROOT / "root/usr/share/rpcd/ucode/zwrt-files.uc").read_text(encoding="utf-8")
        self.assertNotIn("(?:", uc)
        self.assertNotIn("/\\x00/", uc)

        if NODE:
            js = subprocess.run(
                [NODE, "--check", str(ROOT / "htdocs/luci-static/resources/view/zwrt-files/overview.js")],
                capture_output=True,
                text=True,
            )
            self.assertEqual(js.returncode, 0, js.stderr)

    @unittest.skipUnless(MAKE, "GNU make required")
    def test_makefile_openwrt_install_harness(self):
        with tempfile.TemporaryDirectory() as tmp:
            td = Path(tmp)
            inc = td / "include"
            inc.mkdir()
            stage = td / "stage"
            stage.mkdir()
            (td / "rules.mk").write_text(
                "INSTALL_DIR:=install -d -m 0755\nINSTALL_DATA:=install -m 0644\n"
                "INSTALL_CONF:=install -m 0600\nINSTALL_BIN:=install -m 0755\n",
                encoding="utf-8",
            )
            (inc / "package.mk").write_text(
                "define BuildPackage\ntest-install:\n\t$(call Package/$(1)/install,$(STAGE_DIR))\nendef\n",
                encoding="utf-8",
            )
            res = subprocess.run(
                [MAKE, "-C", str(ROOT), f"TOPDIR={td}", f"INCLUDE_DIR={inc}", f"STAGE_DIR={stage}", "test-install"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
            for rel in (
                "www/luci-static/resources/view/zwrt-files/overview.js",
                "www/luci-static/resources/view/zwrt-files/overview.css",
                "www/cgi-bin/zwrt-files-io",
                "usr/share/luci/menu.d/luci-app-zwrt-files.json",
                "usr/share/rpcd/acl.d/luci-app-zwrt-files.json",
                "usr/share/rpcd/ucode/zwrt-files.uc",
                "etc/config/zwrt_files",
                "lib/upgrade/keep.d/luci-app-zwrt-files",
            ):
                self.assertTrue((stage / rel).is_file(), rel)

    def test_raw_binary_stream_cgi_sandbox_and_auth(self):
        with tempfile.TemporaryDirectory() as tmp:
            sr = Path(tmp)
            (sr / "etc/config").mkdir(parents=True)
            (sr / "mnt").mkdir(parents=True)
            (sr / "etc/shadow").write_text("root:secret\n", encoding="utf-8")
            (sr / "etc/config/zwrt_files").write_text("config settings 'main'\n\tlist root '/mnt'\n", encoding="utf-8")
            cgi = str(ROOT / "root/www/cgi-bin/zwrt-files-io")
            base_env = dict(os.environ, ZWRT_FILES_SYSROOT=str(sr), ZWRT_FILES_MOCK_SID="tok999")

            # Reject unauthorized token
            r_unauth = subprocess.run(
                ["sh", cgi],
                env=dict(base_env, REQUEST_METHOD="POST", QUERY_STRING="path=/mnt/a.bin", HTTP_X_ZWRT_SESSION="bad"),
                input=b"hello",
                capture_output=True,
            )
            self.assertIn(b"403 Forbidden", r_unauth.stdout)

            # Reject traversal / outside sandbox
            r_esc = subprocess.run(
                ["sh", cgi],
                env=dict(base_env, REQUEST_METHOD="GET", QUERY_STRING="path=/etc/shadow", HTTP_X_ZWRT_SESSION="tok999"),
                capture_output=True,
            )
            self.assertIn(b"outside_sandbox", r_esc.stdout)

            # Upload 150KB raw binary payload (>100KB form cap) and download back byte-for-byte
            payload = bytes(range(256)) * 600
            r_up = subprocess.run(
                ["sh", cgi],
                env=dict(base_env, REQUEST_METHOD="POST", QUERY_STRING="path=/mnt/blob.bin", HTTP_X_ZWRT_SESSION="tok999"),
                input=payload,
                capture_output=True,
            )
            self.assertIn(b'"ok":true', r_up.stdout)
            self.assertEqual((sr / "mnt/blob.bin").read_bytes(), payload)

            r_dl = subprocess.run(
                ["sh", cgi],
                env=dict(base_env, REQUEST_METHOD="GET", QUERY_STRING="path=/mnt/blob.bin&sid=tok999"),
                capture_output=True,
            )
            head, body = r_dl.stdout.split(b"\r\n\r\n", 1)
            self.assertIn(b"200 OK", head)
            self.assertEqual(body, payload)

    @unittest.skipUnless(UCODE, "ucode runtime required")
    def test_ucode_rpcd_sandbox_file_ops_and_ksmbd(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lib = root / "lib"
            lib.mkdir()
            (lib / "uci.uc").write_text(
                """'use strict';
let store = {
	zwrt_files: { main: { '.type': 'settings', root: ['/mnt', '/tmp'], max_edit_kb: '64' } },
	ksmbd: { globals: { '.type': 'globals', enabled: '1', workgroup: 'WORKGROUP', description: 'ZWRT' } },
	network: { lan: { ipaddr: '192.168.10.1' } }
};
export function cursor() {
	return {
		get: (p, s, o) => (store[p] && store[p][s]) ? store[p][s][o] : null,
		set: (p, s, o, v) => {
			if (!store[p]) store[p] = {};
			if (!store[p][s]) store[p][s] = {};
			if (v == null) store[p][s]['.type'] = o;
			else store[p][s][o] = v;
		},
		delete: (p, s) => { if (store[p]) delete store[p][s]; },
		commit: () => true,
		foreach: (p, t, cb) => {
			if (!store[p]) return;
			for (let k in keys(store[p])) {
				if (store[p][k]['.type'] == t) {
					let cp = { '.name': k };
					for (let fk in keys(store[p][k])) cp[fk] = store[p][k][fk];
					cb(cp);
				}
			}
		}
	};
};
""",
                encoding="utf-8",
            )
            sr = root / "sr"
            (sr / "mnt").mkdir(parents=True)
            (sr / "tmp").mkdir(parents=True)
            (sr / "etc/init.d").mkdir(parents=True)
            (sr / "etc/init.d/ksmbd").write_text("#!/bin/sh\n", encoding="utf-8")
            (sr / "etc/passwd").write_text("root:x:0:0\n", encoding="utf-8")
            harness = root / "run.uc"
            harness.write_text(
                f"""'use strict';
let fn = loadfile('{ROOT / "root/usr/share/rpcd/ucode/zwrt-files.uc"}', {{ raw_mode: true }});
let m = fn()['luci.zwrt_files'];
let rts = m.roots.call();
let esc = m.read_text.call({{ args: {{ path: '/etc/passwd' }} }});
let mk = m.mkdir.call({{ args: {{ path: '/mnt', name: 'docs' }} }});
let wr = m.write_text.call({{ args: {{ path: '/mnt/docs/note.txt', content: 'hello zwrt' }} }});
let rd = m.read_text.call({{ args: {{ path: '/mnt/docs/note.txt' }} }});
let ls = m.list.call({{ args: {{ path: '/mnt/docs' }} }});
let shAdd = m.share_save.call({{ args: {{ section: '', name: 'Media', path: '/mnt/docs', read_only: false, guest_ok: true, users: '' }} }});
let shEsc = m.share_save.call({{ args: {{ section: '', name: 'Bad', path: '/etc', read_only: false, guest_ok: true, users: '' }} }});
let shLs = m.share_list.call();
let shPw = m.share_password.call({{ args: {{ user: 'root', password: 'Password123' }} }});
print(sprintf('%J\\n', {{ rts, esc, mk, wr, rd, ls, shAdd, shEsc, shLs, shPw }}));
""",
                encoding="utf-8",
            )
            cmd = [UCODE, "-L", str(lib)]
            if UCODE_LIB:
                cmd += ["-L", UCODE_LIB]
            cmd.append(str(harness))
            res = subprocess.run(cmd, capture_output=True, text=True, env=dict(os.environ, ZWRT_FILES_SYSROOT=str(sr)))
            self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
            out = json.loads(res.stdout)
            self.assertTrue(out["rts"]["ok"])
            self.assertFalse(out["esc"]["ok"])
            self.assertTrue(out["mk"]["ok"])
            self.assertTrue(out["wr"]["ok"])
            self.assertEqual(out["rd"]["content"], "hello zwrt")
            self.assertEqual(out["ls"]["entries"][0]["name"], "note.txt")
            self.assertTrue(out["shAdd"]["ok"])
            self.assertFalse(out["shEsc"]["ok"])
            self.assertEqual(out["shLs"]["shares"][0]["name"], "Media")
            self.assertTrue(out["shPw"]["ok"])


if __name__ == "__main__":
    unittest.main()
