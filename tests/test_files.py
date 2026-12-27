"""Automated regression tests for standalone AA9skillz-BN/luci-app-zwrt-files."""
import io
import json
import os
import re
import shutil
import subprocess
import tarfile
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
        self.assertIn("PKG_VERSION:=1.2.0", makefile)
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
        self.assertNotIn("write", acl["luci-app-zwrt-files-disk"], "disk overview role must remain strictly read-only")
        for w_fn in ("copy", "move", "chmod", "extract", "compress", "disk_mount", "disk_eject"):
            self.assertIn(w_fn, acl["luci-app-zwrt-files"]["write"]["ubus"]["luci.zwrt_files"])

        uc = (ROOT / "root/usr/share/rpcd/ucode/zwrt-files.uc").read_text(encoding="utf-8")
        self.assertNotIn("(?:", uc)
        self.assertNotIn("/\\x00/", uc)
        self.assertNotRegex(uc, r"/[^/\n]*(\+\?|\*\?|\?\?)[^/\n]*/", "ucode uses POSIX ERE; lazy quantifiers fail")
        self.assertNotRegex(uc, r"\[[^\]\n]*\\s[^\]\n]*\]", "ucode POSIX ERE treats \\s inside [...] literally")
        self.assertIn("version: '1.2.0'", uc)
        self.assertIn("lstat", uc)
        self.assertIn("du:", uc)
        self.assertIn("resolveSandboxedLink", uc)
        self.assertIn("isBinaryContent", uc)
        self.assertIn("disk_mount:", uc)
        self.assertIn("disk_eject:", uc)
        self.assertIn("__RC__:", uc, "archive inspection must check command exit status")
        self.assertIn("function devKey(", uc, "ucode lstat().dev is an object; must compare scalar devKey")

        ov_js = (ROOT / "htdocs/luci-static/resources/view/zwrt-files/overview.js").read_text(encoding="utf-8")
        for tok in ("?v=1.2.0", "computeTreemapLayout", "buildUploadSparkline", "method: 'du'", 'overflow="hidden"', "tmReqId", "刷新", "新建文件", "批量删除", "安全弹出", "挂载到 /mnt", "已存在同名文件", "项失败"):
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

            # Review Focus #4: Symlink escape on GET & symlink overwrite on POST must be rejected
            os.symlink(str(sr / "etc/shadow"), str(sr / "mnt/leak_shadow"))
            r_sym_get = subprocess.run(
                ["sh", cgi],
                env=dict(base_env, REQUEST_METHOD="GET", QUERY_STRING="path=/mnt/leak_shadow&sid=tok999"),
                capture_output=True,
            )
            self.assertIn(b"403 Forbidden", r_sym_get.stdout)
            self.assertIn(b"outside_sandbox", r_sym_get.stdout)
            self.assertNotIn(b"root:secret", r_sym_get.stdout)

            r_sym_post = subprocess.run(
                ["sh", cgi],
                env=dict(base_env, REQUEST_METHOD="POST", QUERY_STRING="path=/mnt/leak_shadow", HTTP_X_ZWRT_SESSION="tok999"),
                input=b"pwn",
                capture_output=True,
            )
            self.assertIn(b"403 Forbidden", r_sym_post.stdout)
            self.assertIn(b"symlink_denied", r_sym_post.stdout)
            self.assertEqual((sr / "etc/shadow").read_text(encoding="utf-8"), "root:secret\n")

            # Raw query control-char / backslash pre-check (before urldecode)
            for bad_q in ("path=/mnt/a%0a", "path=/mnt/a%0d", "path=/mnt/a%5cb", "path=/mnt/a%00b"):
                r_badq = subprocess.run(
                    ["sh", cgi],
                    env=dict(base_env, REQUEST_METHOD="GET", QUERY_STRING=bad_q + "&sid=tok999"),
                    capture_output=True,
                )
                self.assertIn(b"400 Bad Request", r_badq.stdout, f"failed to reject {bad_q}")

            # JSON escaping on quote-bearing & UTF-8 Chinese filename (Important #1)
            r_qjson = subprocess.run(
                ["sh", cgi],
                env=dict(base_env, REQUEST_METHOD="POST", QUERY_STRING="path=/mnt/a%22b.bin", HTTP_X_ZWRT_SESSION="tok999", CONTENT_LENGTH="3"),
                input=b"abc",
                capture_output=True,
            )
            _, qbody = r_qjson.stdout.split(b"\r\n\r\n", 1)
            qobj = json.loads(qbody.decode("utf-8"))
            self.assertTrue(qobj["ok"])
            self.assertEqual(qobj["path"], '/mnt/a"b.bin')

            r_utf8 = subprocess.run(
                ["sh", cgi],
                env=dict(base_env, REQUEST_METHOD="POST", QUERY_STRING="path=/mnt/%E4%B8%AD%E6%96%87.txt", HTTP_X_ZWRT_SESSION="tok999", CONTENT_LENGTH="2"),
                input=b"ok",
                capture_output=True,
            )
            _, u8body = r_utf8.stdout.split(b"\r\n\r\n", 1)
            u8obj = json.loads(u8body.decode("utf-8"))
            self.assertTrue(u8obj["ok"])
            self.assertEqual(u8obj["path"], "/mnt/中文.txt")

            # Upload size limit (1 MiB) & free-space guard (507, including headerless streaming cap: Important #3)
            (sr / "etc/config/zwrt_files").write_text("config settings 'main'\n\tlist root '/mnt'\n\toption max_upload_mb '1'\n", encoding="utf-8")
            r_413_cl = subprocess.run(
                ["sh", cgi],
                env=dict(base_env, REQUEST_METHOD="POST", QUERY_STRING="path=/mnt/huge.bin", HTTP_X_ZWRT_SESSION="tok999", CONTENT_LENGTH="2097152"),
                input=b"x",
                capture_output=True,
            )
            self.assertIn(b"413 Payload Too Large", r_413_cl.stdout)

            r_413_stream = subprocess.run(
                ["sh", cgi],
                env=dict(base_env, REQUEST_METHOD="POST", QUERY_STRING="path=/mnt/huge2.bin", HTTP_X_ZWRT_SESSION="tok999"),
                input=b"Z" * (1024 * 1024 + 64),
                capture_output=True,
            )
            self.assertTrue(b"413 Payload Too Large" in r_413_stream.stdout or b"411 Length Required" in r_413_stream.stdout, r_413_stream.stdout)
            self.assertFalse((sr / "mnt/huge2.bin").exists())

            r_507_stream = subprocess.run(
                ["sh", cgi],
                env=dict(base_env, REQUEST_METHOD="POST", QUERY_STRING="path=/mnt/tight.bin", HTTP_X_ZWRT_SESSION="tok999", ZWRT_FILES_MOCK_AVAIL_KB="32", ZWRT_FILES_RESERVE_KB="16"),
                input=b"T" * 65536,
                capture_output=True,
            )
            self.assertTrue(b"507 Insufficient Storage" in r_507_stream.stdout or b"411 Length Required" in r_507_stream.stdout, r_507_stream.stdout)
            self.assertFalse((sr / "mnt/tight.bin").exists())

            r_507 = subprocess.run(
                ["sh", cgi],
                env=dict(base_env, REQUEST_METHOD="POST", QUERY_STRING="path=/mnt/nospace.bin", HTTP_X_ZWRT_SESSION="tok999", CONTENT_LENGTH="1024", ZWRT_FILES_RESERVE_KB="999999999999"),
                input=b"a" * 1024,
                capture_output=True,
            )
            self.assertIn(b"507 Insufficient Storage", r_507.stdout)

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
            (sr / "mnt/bin.dat").write_bytes(b"\x89PNG\r\n\x1a\n\x00\x00\x00IHDR")
            (sr / "mnt/precious").mkdir(parents=True)
            (sr / "mnt/precious/keep.txt").write_text("do not delete\n", encoding="utf-8")
            (sr / "mnt/nonempty").mkdir(parents=True)
            (sr / "mnt/nonempty/a.txt").write_text("hi\n", encoding="utf-8")
            (sr / "mnt/dash").mkdir(parents=True)
            (sr / "mnt/dash/-rf.txt").write_text("dash safe\n", encoding="utf-8")
            (sr / "mnt/unpacked").mkdir(parents=True)
            os.symlink(str(sr / "etc/passwd"), str(sr / "mnt/leak_link"))
            os.symlink(str(sr / "mnt"), str(sr / "mnt/loop_link"))
            os.symlink(str(sr / "mnt/precious"), str(sr / "mnt/dir_link"))

            # Build malicious Tar-Slip & symlink-entry tarballs for Review Focus #5
            bad_trav = sr / "mnt/bad_trav.tar.gz"
            with tarfile.open(bad_trav, "w:gz") as tf:
                ti = tarfile.TarInfo("../escaped.txt")
                data = b"pwn"
                ti.size = len(data)
                tf.addfile(ti, io.BytesIO(data))
            bad_sym = sr / "mnt/bad_sym.tar.gz"
            with tarfile.open(bad_sym, "w:gz") as tf:
                ti = tarfile.TarInfo("evil_sym")
                ti.type = tarfile.SYMTYPE
                ti.linkname = "/etc/passwd"
                tf.addfile(ti)

            # Mock block info, mounts (OpenWrt /dev/loop0 overlay setup for Important #2!), and SMART readout
            (sr / "mnt/corrupt.tar.gz").write_bytes(b"not a valid gzip tarball")
            (sr / "tmp/mock-block-info").write_text(
                '/dev/mmcblk0p5: UUID="1111" LABEL="boot" TYPE="ext4"\n'
                '/dev/mmcblk0p6: UUID="2222" LABEL="rootfs_data" MOUNT="/overlay" TYPE="f2fs"\n'
                '/dev/sda1: UUID="3333" LABEL="USB_DATA" TYPE="ext4"\n'
                '/dev/sdb1: UUID="4444" LABEL="USB_MOUNTED" MOUNT="/mnt/usb1" TYPE="exfat"\n',
                encoding="utf-8",
            )
            (sr / "tmp/mock-proc-mounts").write_text(
                "/dev/loop0 /overlay f2fs rw 0 0\n"
                "/dev/sdb1 /mnt/usb1 exfat rw 0 0\n",
                encoding="utf-8",
            )
            (sr / "tmp/mock-smart-sda").write_text(
                "SMART overall-health self-assessment test result: PASSED\n"
                "194 Temperature_Celsius     0x0022   112   105   000    Old_age   Always       -       38\n",
                encoding="utf-8",
            )

            harness = root / "run.uc"
            harness.write_text(
                f"""'use strict';
let fn = loadfile('{ROOT / "root/usr/share/rpcd/ucode/zwrt-files.uc"}', {{ raw_mode: true }});
let m = fn()['luci.zwrt_files'];
let rts = m.roots.call();
let esc = m.read_text.call({{ args: {{ path: '/etc/passwd' }} }});
let binRd = m.read_text.call({{ args: {{ path: '/mnt/bin.dat' }} }});
let mk = m.mkdir.call({{ args: {{ path: '/mnt', name: 'docs' }} }});
let wr = m.write_text.call({{ args: {{ path: '/mnt/docs/note.txt', content: 'hello zwrt' }} }});
let rd = m.read_text.call({{ args: {{ path: '/mnt/docs/note.txt' }} }});
let ls = m.list.call({{ args: {{ path: '/mnt/docs' }} }});
let lsMnt = m.list.call({{ args: {{ path: '/mnt' }} }});
let duEsc = m.du.call({{ args: {{ path: '/etc' }} }});
let duMnt = m.du.call({{ args: {{ path: '/mnt' }} }});
let chmSym = m.chmod.call({{ args: {{ path: '/mnt/dir_link', mode: '0777' }} }});
let chmOk = m.chmod.call({{ args: {{ path: '/mnt/docs/note.txt', mode: '0755' }} }});
let cpOk = m.copy.call({{ args: {{ src: '/mnt/docs/note.txt', dst_dir: '/mnt', new_name: 'note_copy.txt' }} }});
let cpSelf = m.copy.call({{ args: {{ src: '/mnt/sub', dst_dir: '/mnt/sub/nested', new_name: 'sub' }} }});
let mvOk = m.move.call({{ args: {{ src: '/mnt/note_copy.txt', dst_dir: '/mnt/docs', new_name: 'note_moved.txt' }} }});
let rmLinkRec = m.remove.call({{ args: {{ path: '/mnt/dir_link', recursive: true }} }});
let rmLeak = m.remove.call({{ args: {{ path: '/mnt/leak_link', recursive: false }} }});
let rmNonEmptyFail = m.remove.call({{ args: {{ path: '/mnt/nonempty', recursive: false }} }});
let rmNonEmptyOk = m.remove.call({{ args: {{ path: '/mnt/nonempty', recursive: true }} }});
let rmRootFail = m.remove.call({{ args: {{ path: '/mnt', recursive: true }} }});
let cmpDash = m.compress.call({{ args: {{ paths: ['/mnt/dash/-rf.txt'], dst_dir: '/mnt', name: 'dash_pack.tar.gz', format: 'tar.gz' }} }});
let extDash = m.extract.call({{ args: {{ path: '/mnt/dash_pack.tar.gz', dst_dir: '/mnt/unpacked' }} }});
let extBadTrav = m.extract.call({{ args: {{ path: '/mnt/bad_trav.tar.gz', dst_dir: '/mnt/unpacked' }} }});
let extBadSym = m.extract.call({{ args: {{ path: '/mnt/bad_sym.tar.gz', dst_dir: '/mnt/unpacked' }} }});
let extCorrupt = m.extract.call({{ args: {{ path: '/mnt/corrupt.tar.gz', dst_dir: '/mnt/unpacked' }} }});
let dsk = m.disks.call();
let mntSys = m.disk_mount.call({{ args: {{ device: '/dev/mmcblk0p5' }} }});
let mntWhole = m.disk_mount.call({{ args: {{ device: '/dev/sda' }} }});
let mntUsb = m.disk_mount.call({{ args: {{ device: '/dev/sda1' }} }});
let ejSys = m.disk_eject.call({{ args: {{ mount: '/overlay' }} }});
let ejRoot = m.disk_eject.call({{ args: {{ mount: '/mnt' }} }});
let ejUsb = m.disk_eject.call({{ args: {{ mount: '/mnt/usb1' }} }});
let shAdd = m.share_save.call({{ args: {{ section: '', name: 'Media', path: '/mnt/docs', read_only: false, guest_ok: true, users: '' }} }});
let shEsc = m.share_save.call({{ args: {{ section: '', name: 'Bad', path: '/etc', read_only: false, guest_ok: true, users: '' }} }});
let shLs = m.share_list.call();
let shPw = m.share_password.call({{ args: {{ user: 'root', password: 'Password123' }} }});
print(sprintf('%J\\n', {{ rts, esc, binRd, mk, wr, rd, ls, lsMnt, duEsc, duMnt, chmSym, chmOk, cpOk, cpSelf, mvOk, rmLinkRec, rmLeak, rmNonEmptyFail, rmNonEmptyOk, rmRootFail, cmpDash, extDash, extBadTrav, extBadSym, extCorrupt, dsk, mntSys, mntWhole, mntUsb, ejSys, ejRoot, ejUsb, shAdd, shEsc, shLs, shPw }}));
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
            self.assertEqual(out["rts"]["version"], "1.2.0")
            self.assertFalse(out["esc"]["ok"])
            self.assertFalse(out["binRd"]["ok"])
            self.assertEqual(out["binRd"]["error"], "binary_file")
            self.assertTrue(out["mk"]["ok"])
            self.assertTrue(out["wr"]["ok"])
            self.assertEqual(out["rd"]["content"], "hello zwrt")
            self.assertEqual(out["ls"]["entries"][0]["name"], "note.txt")
            self.assertIn("mode", out["ls"]["entries"][0])
            # Re-graded Important #13: list must NOT leak symlink target size via stat()
            mnt_by_name = {e["name"]: e for e in out["lsMnt"]["entries"]}
            passwd_sz = (sr / "etc/passwd").stat().st_size
            self.assertNotEqual(mnt_by_name["leak_link"]["size"], passwd_sz, "list must use lstat only for symlinks")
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
            # Review Focus #4: chmod rejects symlink; recursive remove on dir_link unlinks only link, preserves target
            self.assertFalse(out["chmSym"]["ok"])
            self.assertEqual(out["chmSym"]["error"], "cannot_chmod_symlink")
            self.assertTrue(out["chmOk"]["ok"])
            self.assertTrue(out["cpOk"]["ok"])
            self.assertFalse(out["cpSelf"]["ok"])
            self.assertTrue(out["mvOk"]["ok"])
            self.assertTrue(out["rmLinkRec"]["ok"])
            self.assertFalse((sr / "mnt/dir_link").exists())
            self.assertTrue((sr / "mnt/precious/keep.txt").is_file(), "recursive remove on symlink must NEVER delete symlink target")
            self.assertTrue(out["rmLeak"]["ok"])
            self.assertTrue((sr / "etc/passwd").is_file())
            self.assertFalse(out["rmNonEmptyFail"]["ok"])
            self.assertEqual(out["rmNonEmptyFail"]["error"], "directory_not_empty")
            self.assertTrue(out["rmNonEmptyOk"]["ok"])
            self.assertFalse((sr / "mnt/nonempty").exists())
            self.assertFalse(out["rmRootFail"]["ok"])
            # Review Focus #5: dash-prefixed compress/extract + Tar-Slip/symlink rejection
            self.assertTrue(out["cmpDash"]["ok"])
            self.assertTrue(out["extDash"]["ok"])
            self.assertEqual((sr / "mnt/unpacked/-rf.txt").read_text(encoding="utf-8"), "dash safe\n")
            self.assertFalse(out["extBadTrav"]["ok"])
            self.assertEqual(out["extBadTrav"]["error"], "unsafe_archive_entry")
            self.assertFalse((sr / "mnt/escaped.txt").exists())
            self.assertFalse(out["extBadSym"]["ok"])
            self.assertEqual(out["extBadSym"]["error"], "unsafe_archive_entry")
            self.assertFalse(out["extCorrupt"]["ok"])
            # Disk block discovery, SMART health, system-disk mount block, and safe eject
            bdevs = {b["device"]: b for b in out["dsk"]["block_devices"]}
            self.assertTrue(bdevs["/dev/mmcblk0p5"]["is_system_disk"])
            self.assertFalse(bdevs["/dev/sda1"]["is_system_disk"])
            self.assertEqual(bdevs["/dev/sda1"]["smart"]["health"], "PASSED")
            self.assertEqual(bdevs["/dev/sda1"]["smart"]["temp_c"], 38)
            self.assertFalse(out["mntSys"]["ok"])
            self.assertEqual(out["mntSys"]["error"], "system_disk_denied")
            self.assertFalse(out["mntWhole"]["ok"])
            self.assertTrue(out["mntUsb"]["ok"])
            self.assertEqual(out["mntUsb"]["mount"], "/mnt/sda1")
            self.assertFalse(out["ejSys"]["ok"])
            self.assertFalse(out["ejRoot"]["ok"])
            self.assertTrue(out["ejUsb"]["ok"])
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
