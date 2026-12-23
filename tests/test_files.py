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
        self.assertIn("PKG_VERSION:=1.1.0", makefile)
        self.assertIn("PKGARCH:=all", makefile)
        self.assertNotIn("$$f", makefile)

        css = (ROOT / "htdocs/luci-static/resources/view/zwrt-files/overview.css").read_text(encoding="utf-8")
        clean_css = re.sub(r"/\*[\s\S]*?\*/", "", css)
        self.assertEqual(clean_css.count("{"), clean_css.count("}"))
        self.assertIn(':root[data-theme="dark"] .zf2-card', css)
        for tok in (".zf2-tm-card", ".zf2-tm-tile", ".zf2-up-spark", "prefers-reduced-motion", 'html[data-aurora-motion="off"]'):
            self.assertIn(tok, css)

        sh = subprocess.run(["sh", "-n", str(ROOT / "root/www/cgi-bin/zwrt-files-io")], capture_output=True, text=True)
        self.assertEqual(sh.returncode, 0, sh.stderr)

        acl = json.loads((ROOT / "root/usr/share/rpcd/acl.d/luci-app-zwrt-files.json").read_text(encoding="utf-8"))
        self.assertIn("luci-app-zwrt-files", acl)
        self.assertIn("luci-app-zwrt-files-share", acl)
        self.assertIn("luci-app-zwrt-files-disk", acl)
        self.assertIn("du", acl["luci-app-zwrt-files"]["read"]["ubus"]["luci.zwrt_files"])
        self.assertIn("du", acl["luci-app-zwrt-files-disk"]["read"]["ubus"]["luci.zwrt_files"])

        uc = (ROOT / "root/usr/share/rpcd/ucode/zwrt-files.uc").read_text(encoding="utf-8")
        self.assertNotIn("(?:", uc)
        self.assertNotIn("/\\x00/", uc)
        self.assertIn("version: '1.1.0'", uc)
        self.assertIn("lstat", uc)
        self.assertIn("du:", uc)
        self.assertIn("function devKey(", uc, "ucode lstat().dev is an object; must compare scalar devKey")

        ov_js = (ROOT / "htdocs/luci-static/resources/view/zwrt-files/overview.js").read_text(encoding="utf-8")
        for tok in ("?v=1.1.0", "computeTreemapLayout", "buildUploadSparkline", "method: 'du'", 'overflow="hidden"', "tmReqId", "刷新"):
            self.assertIn(tok, ov_js)
        self.assertIn("zf2-disk-clickable", ov_js)
        self.assertRegex(ov_js, r"zf2-disk-clickable[\s\S]{0,400}'keydown'", "clickable mount cards must support Enter/Space")
        self.assertGreaterEqual(ov_js.count("tmCache = null"), 4, "must invalidate tmCache after Tab 1 file mutations")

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
            (sr / "etc/passwd").write_text("root:x:0:0\n" * 200, encoding="utf-8")
            (sr / "mnt/big.bin").write_bytes(b"A" * 4096)
            (sr / "mnt/sub/nested").mkdir(parents=True)
            (sr / "mnt/sub/inner.bin").write_bytes(b"B" * 8192)
            (sr / "mnt/sub/nested/deep.bin").write_bytes(b"C" * 2048)
            os.symlink(str(sr / "etc/passwd"), str(sr / "mnt/leak_link"))
            os.symlink(str(sr / "mnt"), str(sr / "mnt/loop_link"))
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
let duEsc = m.du.call({{ args: {{ path: '/etc' }} }});
let duMnt = m.du.call({{ args: {{ path: '/mnt' }} }});
let shAdd = m.share_save.call({{ args: {{ section: '', name: 'Media', path: '/mnt/docs', read_only: false, guest_ok: true, users: '' }} }});
let shEsc = m.share_save.call({{ args: {{ section: '', name: 'Bad', path: '/etc', read_only: false, guest_ok: true, users: '' }} }});
let shLs = m.share_list.call();
let shPw = m.share_password.call({{ args: {{ user: 'root', password: 'Password123' }} }});
print(sprintf('%J\\n', {{ rts, esc, mk, wr, rd, ls, duEsc, duMnt, shAdd, shEsc, shLs, shPw }}));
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
            self.assertEqual(out["rts"]["version"], "1.1.0")
            self.assertFalse(out["esc"]["ok"])
            self.assertTrue(out["mk"]["ok"])
            self.assertTrue(out["wr"]["ok"])
            self.assertEqual(out["rd"]["content"], "hello zwrt")
            self.assertEqual(out["ls"]["entries"][0]["name"], "note.txt")
            self.assertFalse(out["duEsc"]["ok"])
            self.assertEqual(out["duEsc"]["error"], "outside_sandbox")
            self.assertTrue(out["duMnt"]["ok"])
            self.assertFalse(out["duMnt"]["truncated"])
            du_items = {it["name"]: it for it in out["duMnt"]["items"]}
            # Critical #1: depth-2 file included & normal subfolder NOT misclassified as mountpoint
            self.assertEqual(du_items["sub"]["bytes"], 10240)
            self.assertFalse(du_items["sub"]["is_mount"])
            self.assertTrue(du_items["sub"]["drillable"])
            self.assertEqual(du_items["big.bin"]["bytes"], 4096)
            self.assertEqual(du_items["docs"]["bytes"], 10)
            # Symlinks must not be followed (neither leak /etc/passwd bytes nor infinite loop)
            self.assertEqual(du_items.get("leak_link", {}).get("bytes", 0), 0)
            self.assertEqual(du_items.get("loop_link", {}).get("bytes", 0), 0)
            self.assertEqual(out["duMnt"]["items"][0]["name"], "sub")
            self.assertTrue(out["shAdd"]["ok"])
            self.assertFalse(out["shEsc"]["ok"])
            self.assertEqual(out["shLs"]["shares"][0]["name"], "Media")
            self.assertTrue(out["shPw"]["ok"])

    @unittest.skipUnless(NODE, "node runtime required")
    def test_treemap_and_upload_sparkline_in_node(self):
        script = f"""
const fs = require('fs');
const assert = require('assert');
const src = fs.readFileSync('{ROOT / "htdocs/luci-static/resources/view/zwrt-files/overview.js"}', 'utf8');
const view = {{ extend: (o) => o }};
const rpc = {{ declare: () => () => Promise.resolve({{}}) }};
const ui = {{}};
const mod = new Function('view', 'rpc', 'ui', src)(view, rpc, ui);

assert.strictEqual(typeof mod.escHtml, 'function');
assert.strictEqual(typeof mod.classifyFileCategory, 'function');
assert.strictEqual(typeof mod.computeTreemapLayout, 'function');
assert.strictEqual(typeof mod.renderTreemapSvg, 'function');
assert.strictEqual(typeof mod.buildUploadSparkline, 'function');

// 1. Category classification
assert.strictEqual(mod.classifyFileCategory({{ type: 'directory', name: 'sda1' }}), 'dir');
assert.strictEqual(mod.classifyFileCategory({{ type: 'file', name: 'fw.tar.gz' }}), 'archive');
assert.strictEqual(mod.classifyFileCategory({{ type: 'file', name: 'clip.mp4' }}), 'media');
assert.strictEqual(mod.classifyFileCategory({{ type: 'file', name: 'openclash.yaml' }}), 'text');
assert.strictEqual(mod.classifyFileCategory({{ type: 'file', name: 'blob.dat' }}), 'other');

// 2. Squarified Treemap: full area coverage, no negative/NaN, XSS escaping
const items = [
	{{ name: 'movies', path: '/mnt/movies', type: 'directory', bytes: 6000000, drillable: true, is_mount: true }},
	{{ name: '<img src=x onerror=alert(1)>.tar.gz', path: '/mnt/a.tar.gz', type: 'file', bytes: 3000000, drillable: false }},
	{{ name: 'config.yaml', path: '/mnt/config.yaml', type: 'file', bytes: 1000000, drillable: false }},
	{{ name: 'empty.txt', path: '/mnt/empty.txt', type: 'file', bytes: 0, drillable: false }}
];
const rects = mod.computeTreemapLayout(items, 720, 260);
assert.strictEqual(rects.length, 3, '0-byte items filtered out');
let areaSum = 0;
for (const r of rects) {{
	assert.ok(isFinite(r.x) && isFinite(r.y) && isFinite(r.w) && isFinite(r.h));
	assert.ok(r.x >= 0 && r.y >= 0 && r.w > 0 && r.h > 0);
	assert.ok(r.x + r.w <= 720.5 && r.y + r.h <= 260.5);
	areaSum += r.w * r.h;
}}
assert.ok(Math.abs(areaSum - 720 * 260) < 100, 'Treemap area sum should fill viewport: ' + areaSum);

const tmSvg = mod.renderTreemapSvg(rects, 720, 260);
assert.ok(tmSvg.includes('<svg') && tmSvg.includes('zf2-tm-tile'));
assert.ok(tmSvg.includes('overflow="hidden"'), 'Treemap tile labels must be clipped inside tile bounds');
assert.ok(!tmSvg.includes('<img src=x'), 'XSS must be escaped in Treemap SVG');
assert.ok(tmSvg.includes('&lt;img'));
assert.ok(!tmSvg.includes('NaN'));

// Empty Treemap
assert.strictEqual(mod.computeTreemapLayout([], 720, 260).length, 0);
assert.strictEqual(mod.computeTreemapLayout([{{ name: 'z', bytes: 0 }}], 720, 260).length, 0);

// 3. Upload rate mini sparkline: 0, 1, multi-sample bounds
const u0 = mod.buildUploadSparkline([], 120, 24);
assert.strictEqual(u0.hasPoint, false);
const u1 = mod.buildUploadSparkline([{{ ts: 1000, bps: 1048576 }}], 120, 24);
assert.strictEqual(u1.hasPoint, true);
assert.ok(u1.lineD.startsWith('M0,') && u1.areaD.endsWith('Z'));
const u3 = mod.buildUploadSparkline([{{ ts: 1, bps: 0 }}, {{ ts: 2, bps: 5000000 }}, {{ ts: 3, bps: 10000000 }}], 120, 24);
assert.strictEqual(u3.hasPoint, true);
assert.strictEqual(u3.peakBps, 10000000);
for (const m of u3.lineD.matchAll(/[ML]([0-9.]+),([0-9.]+)/g)) {{
	const y = Number(m[2]);
	assert.ok(y >= 1.9 && y <= 22.1, 'Sparkline Y clipped: ' + y);
}}

console.log('FILES_VIZ_OK');
"""
        res = subprocess.run([NODE, "-e", script], capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
        self.assertIn("FILES_VIZ_OK", res.stdout)


if __name__ == "__main__":
    unittest.main()
