'use strict';

import { readfile, writefile, stat, lstat, lsdir, mkdir, unlink, rename, access, popen, realpath } from 'fs';
import { cursor } from 'uci';

const SYSROOT = getenv('ZWRT_FILES_SYSROOT') || '';
const DEFAULT_ROOTS = ['/mnt', '/opt', '/tmp', '/etc/openclash', '/www/luci-static/zwrt/wallpapers'];
const SAFE_FS_TYPES = {
	ext4: true, ext3: true, ext2: true,
	exfat: true, vfat: true, ntfs: true, ntfs3: true,
	btrfs: true, xfs: true, f2fs: true
};
const SYSTEM_MOUNTS = {
	'/': true, '/overlay': true, '/rom': true, '/boot': true, '/boot/efi': true
};

function sp(p) {
	return SYSROOT ? (SYSROOT + p) : p;
}

function shQuote(s) {
	return "'" + replace('' + s, /'/g, "'\\''") + "'";
}

function getAuthorizedRoots() {
	let c = cursor();
	let list = c.get('zwrt_files', 'main', 'root');
	let out = [];
	if (type(list) == 'array' && length(list) > 0) {
		for (let r in list) {
			if (type(r) == 'string' && substr(r, 0, 1) == '/' && index(r, '..') < 0)
				push(out, r);
		}
	}
	return length(out) ? out : DEFAULT_ROOTS;
}

function maxEditBytes() {
	let c = cursor();
	let kb = int(c.get('zwrt_files', 'main', 'max_edit_kb') || '256');
	if (kb != kb || kb < 16 || kb > 2048) kb = 256;
	return kb * 1024;
}

function maxUploadMb() {
	let c = cursor();
	let mb = int(c.get('zwrt_files', 'main', 'max_upload_mb') || '512');
	if (mb != mb || mb < 1 || mb > 2047) mb = 512;
	return mb;
}

function maxExtractBytes() {
	let c = cursor();
	let mb = int(c.get('zwrt_files', 'main', 'max_extract_mb') || '256');
	if (mb != mb || mb < 1 || mb > 1024) mb = 256;
	return mb * 1048576;
}

function normalizePath(p) {
	if (type(p) != 'string' || !length(p) || substr(p, 0, 1) != '/')
		return null;
	if (index(p, '..') >= 0 || index(p, "\x00") >= 0)
		return null;
	let parts = split(p, '/');
	let clean = [];
	for (let seg in parts) {
		if (!length(seg) || seg == '.') continue;
		push(clean, seg);
	}
	return '/' + join('/', clean);
}

function isSafeName(s) {
	return type(s) == 'string' && length(s) >= 1 && length(s) <= 128 &&
		s != '.' && s != '..' && index(s, '/') < 0 && index(s, '\\') < 0 &&
		index(s, "\x00") < 0 && index(s, '\n') < 0 && index(s, '\r') < 0;
}

function isSafeShareName(s) {
	return type(s) == 'string' && length(s) >= 1 && length(s) <= 48 && !!match(s, /^[A-Za-z0-9._-]+$/);
}

function resolveSandboxed(logicalPath, allowMissingLeaf) {
	let norm = normalizePath(logicalPath);
	if (!norm) return null;
	let roots = getAuthorizedRoots();
	let hostTarget = sp(norm);

	let checkHost = realpath(hostTarget);
	if (!checkHost && allowMissingLeaf) {
		let idx = rindex(norm, '/');
		let parentNorm = idx > 0 ? substr(norm, 0, idx) : '/';
		let leaf = substr(norm, idx + 1);
		if (!isSafeName(leaf))
			return null;
		let parentReal = realpath(sp(parentNorm));
		if (!parentReal) return null;
		checkHost = parentReal + '/' + leaf;
	}
	if (!checkHost) return null;

	for (let r in roots) {
		let rootReal = realpath(sp(r));
		if (!rootReal) continue;
		if (checkHost == rootReal || substr(checkHost, 0, length(rootReal) + 1) == (rootReal + '/')) {
			return { logical: norm, host: checkHost, root: r };
		}
	}
	return null;
}

// Parent-realpath + leaf-lstat resolver: NEVER follows the final leaf symlink (safe for remove/chmod/rename/move/copy)
function resolveSandboxedLink(logicalPath) {
	let norm = normalizePath(logicalPath);
	if (!norm || norm == '/') return null;
	let roots = getAuthorizedRoots();
	for (let r in roots) {
		if (norm == normalizePath(r))
			return { logical: norm, host: realpath(sp(norm)) || sp(norm), root: r, is_root: true };
	}
	let idx = rindex(norm, '/');
	let parentNorm = idx > 0 ? substr(norm, 0, idx) : '/';
	let leaf = substr(norm, idx + 1);
	if (!isSafeName(leaf))
		return null;
	let parentReal = realpath(sp(parentNorm));
	if (!parentReal) return null;
	let candidate = parentReal + '/' + leaf;

	for (let r in roots) {
		let rootReal = realpath(sp(r));
		if (!rootReal) continue;
		if (parentReal == rootReal || substr(parentReal, 0, length(rootReal) + 1) == (rootReal + '/')) {
			return { logical: norm, host: candidate, parent_host: parentReal, leaf, root: r, is_root: false };
		}
	}
	return null;
}

function runCmd(cmd) {
	let fd = popen(cmd, 'r');
	if (!fd) return '';
	let out = fd.read('all') || '';
	fd.close();
	return out;
}

function runCmdWithRc(cmd) {
	let fd = popen(cmd + '; printf "\\n__RC__:%d\\n" "$?"', 'r');
	if (!fd) return { rc: 1, out: '' };
	let raw = fd.read('all') || '';
	fd.close();
	let pos = rindex(raw, '\n__RC__:');
	if (pos < 0) return { rc: 1, out: raw };
	let rc_s = trim(substr(raw, pos + 8));
	let rc = match(rc_s, /^[0-9]+$/) ? int(rc_s) : 1;
	return { rc, out: substr(raw, 0, pos) };
}

function devKey(st) {
	if (!st || st.dev == null) return null;
	if (type(st.dev) == 'object')
		return '' + (st.dev.major ?? '') + ':' + (st.dev.minor ?? '');
	return '' + st.dev;
}

function formatMode(st) {
	if (!st) return '0000';
	if (type(st.mode) == 'int')
		return sprintf('%04o', st.mode & 4095);
	if (type(st.perm) == 'object') {
		let p = st.perm;
		let s = (p.setuid ? 4 : 0) + (p.setgid ? 2 : 0) + (p.sticky ? 1 : 0);
		let u = (p.user_read ? 4 : 0) + (p.user_write ? 2 : 0) + (p.user_exec ? 1 : 0);
		let g = (p.group_read ? 4 : 0) + (p.group_write ? 2 : 0) + (p.group_exec ? 1 : 0);
		let o = (p.other_read ? 4 : 0) + (p.other_write ? 2 : 0) + (p.other_exec ? 1 : 0);
		return sprintf('%d%d%d%d', s, u, g, o);
	}
	return '0000';
}

function isBinaryContent(content) {
	if (type(content) != 'string')
		return false;
	if (index(content, "\x00") >= 0)
		return true;
	let sampleLen = length(content) > 4096 ? 4096 : length(content);
	if (sampleLen == 0)
		return false;
	let ctrl = 0;
	for (let i = 0; i < sampleLen; i++) {
		let b = ord(content, i);
		if (b < 32 && b != 9 && b != 10 && b != 13 && b != 12 && b != 8)
			ctrl++;
	}
	return (ctrl * 10) > sampleLen;
}

function availKbForHostDir(hostDir) {
	let out = runCmd('df -kP ' + shQuote(hostDir) + ' 2>/dev/null');
	let lines = split(out, '\n');
	if (length(lines) < 2) return null;
	let p = split(trim(lines[1]), /\s+/);
	if (length(p) < 4) return null;
	let kb = int(p[3]);
	return (kb == kb && kb >= 0) ? kb : null;
}

function isUnsafeArchivePath(p) {
	if (type(p) != 'string' || !length(p))
		return true;
	if (substr(p, 0, 1) == '/' || index(p, '\\') >= 0 || index(p, "\x00") >= 0)
		return true;
	for (let seg in split(p, '/')) {
		if (seg == '..')
			return true;
	}
	return false;
}

function hasSymlinkAlongDest(dstHost, relEntry) {
	let clean = replace(relEntry, /^\.\//, '');
	let cur = dstHost;
	for (let seg in split(clean, '/')) {
		if (!length(seg) || seg == '.') continue;
		cur = cur + '/' + seg;
		let st = lstat(cur);
		if (st && st.type == 'link')
			return true;
	}
	return false;
}

function inspectTarArchive(archiveHost, isGz, dstHost) {
	let flag = isGz ? '-tvzf' : '-tvf';
	let res = runCmdWithRc('tar ' + flag + ' ' + shQuote(archiveHost) + ' 2>/dev/null');
	if (res.rc != 0)
		return { ok: false, error: 'invalid_archive' };
	let lines = split(res.out, '\n');
	let entries = 0;
	let totalBytes = 0;
	let maxBytes = maxExtractBytes();

	for (let raw in lines) {
		let line = trim(raw);
		if (!length(line)) continue;
		let kind = substr(line, 0, 1);
		// Strictly allow only regular files ('-') and directories ('d'); reject symlinks, hardlinks, devices & FIFOs
		if (kind != '-' && kind != 'd')
			return { ok: false, error: 'unsafe_archive_entry' };
		entries++;
		if (entries > 2000)
			return { ok: false, error: 'archive_too_many_entries' };

		// Pure POSIX ERE for GNU/BusyBox ISO date & BSD month-day tar -tv output (zero PCRE lazy quantifiers)
		let m = match(line, /^[a-zA-Z-]{10}\s+\S+\s+([0-9]+)\s+[0-9]{4}-[0-9]{2}-[0-9]{2}\s+[0-9:]+\s+(.+)$/);
		if (!m)
			m = match(line, /^[a-zA-Z-]{10}\s+[0-9]+\s+\S+\s+\S+\s+([0-9]+)\s+[A-Za-z]{3}\s+[0-9]{1,2}\s+[0-9:]{4,5}\s+(.+)$/);
		let sz = 0;
		let path = '';
		if (m) {
			sz = int(m[1] || '0');
			path = trim(m[2]);
		} else {
			let cols = split(line, /\s+/);
			if (length(cols) < 6)
				return { ok: false, error: 'unsafe_archive_entry' };
			sz = int(cols[2] || '0');
			path = join(' ', slice(cols, 5));
		}
		if (sz == sz && sz > 0)
			totalBytes += sz;
		if (totalBytes > maxBytes)
			return { ok: false, error: 'archive_too_large' };
		if (isUnsafeArchivePath(path))
			return { ok: false, error: 'unsafe_archive_entry' };
		if (hasSymlinkAlongDest(dstHost, path))
			return { ok: false, error: 'symlink_in_destination' };
	}
	if (entries == 0)
		return { ok: false, error: 'empty_or_invalid_archive' };

	let availKb = availKbForHostDir(dstHost);
	if (availKb != null && availKb > 0) {
		let needKb = int((totalBytes + 1023) / 1024);
		if ((needKb + 16384) > availKb)
			return { ok: false, error: 'insufficient_space' };
	}
	return { ok: true, entries, totalBytes };
}

function inspectZipArchive(archiveHost, dstHost) {
	let res = runCmdWithRc('unzip -l ' + shQuote(archiveHost) + ' 2>/dev/null');
	if (res.rc != 0)
		return { ok: false, error: 'invalid_archive' };
	let lines = split(res.out, '\n');
	let entries = 0;
	let totalBytes = 0;
	let maxBytes = maxExtractBytes();
	let inBody = false;

	for (let raw in lines) {
		let line = trim(raw);
		if (!length(line)) continue;
		if (match(line, /^[- ]+$/)) {
			inBody = !inBody;
			continue;
		}
		if (!inBody) continue;
		let m = match(line, /^([0-9]+)\s+[0-9-]+\s+[0-9:]+\s+(.+)$/);
		if (!m)
			return { ok: false, error: 'unsafe_archive_entry' };
		entries++;
		if (entries > 2000)
			return { ok: false, error: 'archive_too_many_entries' };
		let sz = int(m[1]);
		let path = trim(m[2]);
		if (sz == sz && sz > 0)
			totalBytes += sz;
		if (totalBytes > maxBytes)
			return { ok: false, error: 'archive_too_large' };
		if (isUnsafeArchivePath(path))
			return { ok: false, error: 'unsafe_archive_entry' };
		if (hasSymlinkAlongDest(dstHost, path))
			return { ok: false, error: 'symlink_in_destination' };
	}
	if (entries == 0)
		return { ok: false, error: 'empty_or_invalid_archive' };

	// If Info-ZIP zipinfo (-Z -s) is present, also reject Unix symlink entries (mode starting with 'l')
	let zinfo = runCmdWithRc('unzip -Z -s ' + shQuote(archiveHost) + ' 2>/dev/null');
	if (zinfo.rc == 0 && length(trim(zinfo.out)) > 0) {
		for (let ln in split(zinfo.out, '\n')) {
			if (substr(trim(ln), 0, 1) == 'l')
				return { ok: false, error: 'unsafe_archive_entry' };
		}
	}

	let availKb = availKbForHostDir(dstHost);
	if (availKb != null && availKb > 0) {
		let needKb = int((totalBytes + 1023) / 1024);
		if ((needKb + 16384) > availKb)
			return { ok: false, error: 'insufficient_space' };
	}
	return { ok: true, entries, totalBytes };
}

function parentDiskName(dev) {
	let m1 = match(dev, /^\/dev\/(mmcblk[0-9]+)p[0-9]+$/);
	if (m1) return m1[1];
	let m2 = match(dev, /^\/dev\/(nvme[0-9]+n[0-9]+)p[0-9]+$/);
	if (m2) return m2[1];
	let m3 = match(dev, /^\/dev\/(sd[a-z])[0-9]+$/);
	if (m3) return m3[1];
	return null;
}

function parseProcMounts() {
	let raw = SYSROOT
		? (readfile(sp('/tmp/mock-proc-mounts')) || '')
		: (readfile('/proc/mounts') || '');
	let byDev = {};
	let byMount = {};
	let systemDisks = {};
	for (let line in split(raw, '\n')) {
		let p = split(trim(line), /\s+/);
		if (length(p) < 3) continue;
		let dev = p[0];
		let mp = p[1];
		byDev[dev] = mp;
		byMount[mp] = { device: dev, fstype: p[2] };
		if (SYSTEM_MOUNTS[mp]) {
			let pd = parentDiskName(dev);
			if (pd) systemDisks[pd] = true;
		}
	}
	return { byDev, byMount, systemDisks };
}

function readSmartInfo(diskName) {
	if (!diskName || !match(diskName, /^[a-z0-9]+$/))
		return null;
	let raw = '';
	if (SYSROOT) {
		raw = readfile(sp('/tmp/mock-smart-' + diskName)) || '';
	} else if (access('/usr/sbin/smartctl', 'x')) {
		raw = runCmd('/usr/sbin/smartctl -n standby -H -A /dev/' + diskName + ' 2>/dev/null');
	}
	if (!length(trim(raw)))
		return null;
	let health = null;
	if (index(raw, 'PASSED') >= 0) health = 'PASSED';
	else if (index(raw, 'FAILED') >= 0) health = 'FAILED';
	else if (index(raw, 'STANDBY') >= 0) health = 'STANDBY';

	let temp_c = null;
	for (let line in split(raw, '\n')) {
		if (match(line, /Temperature_Celsius|Airflow_Temperature|Temperature:/)) {
			let tm = match(line, /([0-9]{1,3})\s*(C|\(|$)/);
			if (!tm) {
				let cols = split(trim(line), /\s+/);
				if (length(cols) >= 10 && match(cols[9], /^[0-9]{1,3}$/))
					temp_c = int(cols[9]);
			} else {
				let v = int(tm[1]);
				if (v == v && v > 0 && v < 120)
					temp_c = v;
			}
			if (temp_c != null) break;
		}
	}
	if (health == null && temp_c == null)
		return null;
	return { health, temp_c };
}

function readBlockDevices(mounts) {
	let raw = SYSROOT
		? (readfile(sp('/tmp/mock-block-info')) || '')
		: runCmd('block info 2>/dev/null');
	let parsedRows = [];
	let smartCache = {};

	// Pass 1: parse all block info rows & cross-populate systemDisks (handles OpenWrt /dev/loop0 /overlay setups!)
	for (let line in split(raw, '\n')) {
		let s = trim(line);
		if (!length(s)) continue;
		let dm = match(s, /^(\/dev\/[A-Za-z0-9]+):/);
		if (!dm) continue;
		let dev = dm[1];
		let uuidM = match(s, /UUID="([^"]*)"/);
		let labelM = match(s, /LABEL="([^"]*)"/);
		let mountM = match(s, /MOUNT="([^"]*)"/);
		let typeM = match(s, /TYPE="([^"]*)"/);
		let mp = (mountM ? mountM[1] : '') || mounts.byDev[dev] || '';
		let pd = parentDiskName(dev);
		if (pd && SYSTEM_MOUNTS[mp])
			mounts.systemDisks[pd] = true;
		push(parsedRows, {
			dev,
			pd,
			uuid: uuidM ? uuidM[1] : '',
			label: labelM ? labelM[1] : '',
			fstype: typeM ? lc(typeM[1]) : '',
			mp
		});
	}

	// Pass 2: classify each partition with complete systemDisks map
	let out = [];
	for (let r in parsedRows) {
		let isSys = !!(r.pd && mounts.systemDisks[r.pd]) || !!SYSTEM_MOUNTS[r.mp];
		let removable = false;
		if (r.pd) {
			let remTxt = readfile(sp('/sys/block/' + r.pd + '/removable'));
			if (remTxt && trim(remTxt) == '1')
				removable = true;
			else if (substr(r.pd, 0, 2) == 'sd' && !isSys)
				removable = true;
		}
		if (r.pd && !(r.pd in smartCache))
			smartCache[r.pd] = readSmartInfo(r.pd);

		push(out, {
			device: r.dev,
			parent_disk: r.pd || '',
			uuid: r.uuid,
			label: r.label,
			fstype: r.fstype,
			mount: r.mp,
			mounted: length(r.mp) > 0,
			is_system_disk: isSys,
			removable,
			mountable: (!length(r.mp) && !isSys && !!SAFE_FS_TYPES[r.fstype]),
			smart: r.pd ? smartCache[r.pd] : null
		});
	}
	return out;
}

const methods = {
	roots: {
		call: function() {
			let items = [];
			for (let r in getAuthorizedRoots()) {
				let st = stat(sp(r));
				push(items, {
					path: r,
					exists: !!(st && st.type == 'directory')
				});
			}
			return {
				ok: true,
				version: '1.2.0',
				roots: items,
				max_edit_bytes: maxEditBytes(),
				max_upload_mb: maxUploadMb()
			};
		}
	},

	list: {
		args: { path: '' },
		call: function(req) {
			let res = resolveSandboxed(req.args.path, false);
			if (!res) return { ok: false, error: 'outside_sandbox' };
			let st = stat(res.host);
			if (!st || st.type != 'directory')
				return { ok: false, error: 'not_a_directory' };

			let names = lsdir(res.host) || [];
			let entries = [];
			for (let name in names) {
				if (name == '.' || name == '..') continue;
				let full = res.host + '/' + name;
				let lst = lstat(full);
				if (!lst) continue;
				// Never stat() symlinks so target metadata outside the sandbox is never leaked
				let est = (lst.type == 'link') ? lst : (stat(full) || lst);
				push(entries, {
					name,
					path: (res.logical == '/' ? '' : res.logical) + '/' + name,
					type: lst.type == 'link' ? 'link' : est.type,
					is_link: (lst.type == 'link'),
					mode: formatMode(est),
					size: est.size || 0,
					mtime: est.mtime || 0
				});
			}
			sort(entries, function(a, b) {
				if ((a.type == 'directory') != (b.type == 'directory'))
					return (a.type == 'directory') ? -1 : 1;
				return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0);
			});
			return { ok: true, path: res.logical, root: res.root, entries };
		}
	},

	du: {
		args: { path: '' },
		call: function(req) {
			let res = resolveSandboxed(req.args.path, false);
			if (!res) return { ok: false, error: 'outside_sandbox' };
			let rootSt = lstat(res.host);
			if (!rootSt || rootSt.type != 'directory')
				return { ok: false, error: 'not_a_directory' };

			const MAX_DEPTH = 3;
			const MAX_ENTRIES = 4000;
			let baseDev = devKey(rootSt);
			let scanned = 0;
			let truncated = false;
			let names = lsdir(res.host) || [];
			let rawItems = [];
			let totalBytes = 0;

			for (let name in names) {
				if (name == '.' || name == '..') continue;
				if (scanned >= MAX_ENTRIES) {
					truncated = true;
					break;
				}
				scanned++;
				let full = res.host + '/' + name;
				let est = lstat(full);
				if (!est) continue;
				let logicalChild = (res.logical == '/' ? '' : res.logical) + '/' + name;

				if (est.type == 'file') {
					let sz = est.size || 0;
					totalBytes += sz;
					push(rawItems, {
						name,
						path: logicalChild,
						type: 'file',
						bytes: sz,
						drillable: false,
						is_mount: false
					});
				} else if (est.type == 'directory') {
					let childDev = devKey(est);
					let isMount = (baseDev != null && childDev != null && childDev != baseDev);
					let dirBytes = 0;
					let childCnt = 0;
					let stack = [ { dir: full, depth: 1 } ];
					while (length(stack) > 0) {
						if (scanned >= MAX_ENTRIES) {
							truncated = true;
							break;
						}
						let frame = pop(stack);
						let kids = lsdir(frame.dir) || [];
						for (let k in kids) {
							if (k == '.' || k == '..') continue;
							if (scanned >= MAX_ENTRIES) {
								truncated = true;
								break;
							}
							scanned++;
							let kf = frame.dir + '/' + k;
							let kst = lstat(kf);
							if (!kst) continue;
							if (kst.type == 'file') {
								dirBytes += (kst.size || 0);
								childCnt++;
							} else if (kst.type == 'directory') {
								childCnt++;
								let kDev = devKey(kst);
								if (frame.depth < MAX_DEPTH && (childDev == null || kDev == null || kDev == childDev))
									push(stack, { dir: kf, depth: frame.depth + 1 });
							}
						}
					}
					totalBytes += dirBytes;
					push(rawItems, {
						name,
						path: logicalChild,
						type: 'directory',
						bytes: dirBytes,
						children_count: childCnt,
						drillable: true,
						is_mount: isMount
					});
				} else {
					push(rawItems, {
						name,
						path: logicalChild,
						type: est.type || 'link',
						bytes: 0,
						drillable: false,
						is_mount: false
					});
				}
			}

			sort(rawItems, function(a, b) {
				if (b.bytes != a.bytes) return b.bytes - a.bytes;
				return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0);
			});

			let items = rawItems;
			if (length(rawItems) > 30) {
				items = slice(rawItems, 0, 30);
				let restBytes = 0;
				let restCnt = 0;
				for (let i = 30; i < length(rawItems); i++) {
					restBytes += rawItems[i].bytes;
					restCnt++;
				}
				push(items, {
					name: '其他 ' + restCnt + ' 项',
					path: '',
					type: 'other',
					bytes: restBytes,
					drillable: false,
					is_mount: false
				});
			}

			return {
				ok: true,
				path: res.logical,
				root: res.root,
				total_bytes: totalBytes,
				truncated,
				items
			};
		}
	},

	read_text: {
		args: { path: '' },
		call: function(req) {
			let res = resolveSandboxed(req.args.path, false);
			if (!res) return { ok: false, error: 'outside_sandbox' };
			let st = stat(res.host);
			if (!st || st.type != 'file')
				return { ok: false, error: 'not_a_file' };
			let limit = maxEditBytes();
			if ((st.size || 0) > limit)
				return { ok: false, error: 'file_too_large', size: st.size, limit };
			let content = readfile(res.host);
			if (content == null) return { ok: false, error: 'read_failed' };
			if (isBinaryContent(content))
				return { ok: false, error: 'binary_file' };
			return { ok: true, path: res.logical, size: st.size || 0, content };
		}
	},

	write_text: {
		args: { path: '', content: '' },
		call: function(req) {
			let res = resolveSandboxed(req.args.path, true);
			if (!res) return { ok: false, error: 'outside_sandbox' };
			let lst = lstat(res.host);
			if (lst && lst.type == 'link')
				return { ok: false, error: 'symlink_denied' };
			let text = '' + (req.args.content ?? '');
			if (length(text) > maxEditBytes())
				return { ok: false, error: 'content_too_large' };
			let ok = writefile(res.host, text);
			if (ok == null) return { ok: false, error: 'write_failed' };
			return { ok: true, path: res.logical, bytes: length(text) };
		}
	},

	mkdir: {
		args: { path: '', name: '' },
		call: function(req) {
			if (!isSafeName(req.args.name))
				return { ok: false, error: 'invalid_name' };
			let base = normalizePath(req.args.path);
			if (!base) return { ok: false, error: 'invalid_path' };
			let target = (base == '/' ? '' : base) + '/' + req.args.name;
			let res = resolveSandboxed(target, true);
			if (!res) return { ok: false, error: 'outside_sandbox' };
			if (!mkdir(res.host, 0755))
				return { ok: false, error: 'mkdir_failed' };
			return { ok: true, path: res.logical };
		}
	},

	rename: {
		args: { path: '', new_name: '' },
		call: function(req) {
			if (!isSafeName(req.args.new_name))
				return { ok: false, error: 'invalid_name' };
			let src = resolveSandboxedLink(req.args.path);
			if (!src || src.is_root)
				return { ok: false, error: 'cannot_rename_root' };
			if (!lstat(src.host))
				return { ok: false, error: 'not_found' };
			let idx = rindex(src.logical, '/');
			let dstLogical = (idx > 0 ? substr(src.logical, 0, idx) : '') + '/' + req.args.new_name;
			let dst = resolveSandboxed(dstLogical, true);
			if (!dst) return { ok: false, error: 'outside_sandbox' };
			if (lstat(dst.host))
				return { ok: false, error: 'already_exists' };
			if (!rename(src.host, dst.host))
				return { ok: false, error: 'rename_failed' };
			return { ok: true, path: dst.logical };
		}
	},

	remove: {
		args: { path: '', recursive: false },
		call: function(req) {
			let res = resolveSandboxedLink(req.args.path);
			if (!res) return { ok: false, error: 'outside_sandbox' };
			if (res.is_root) return { ok: false, error: 'cannot_delete_root' };
			let lst = lstat(res.host);
			if (!lst) return { ok: false, error: 'not_found' };
			// Never follow or rm -rf a symlink target: unlink the symlink itself only
			if (lst.type == 'link') {
				if (!unlink(res.host))
					return { ok: false, error: 'unlink_failed' };
				return { ok: true, path: res.logical };
			}
			if (lst.type == 'directory') {
				let kids = lsdir(res.host) || [];
				let nonEmpty = false;
				for (let k in kids) {
					if (k != '.' && k != '..') {
						nonEmpty = true;
						break;
					}
				}
				if (nonEmpty && !req.args.recursive)
					return { ok: false, error: 'directory_not_empty' };
				let rc = nonEmpty
					? system(['rm', '-rf', res.host])
					: system(['rmdir', res.host]);
				return { ok: rc == 0, path: res.logical, error: rc == 0 ? null : 'remove_failed' };
			}
			if (!unlink(res.host))
				return { ok: false, error: 'unlink_failed' };
			return { ok: true, path: res.logical };
		}
	},

	copy: {
		args: { src: '', dst_dir: '', new_name: '' },
		call: function(req) {
			let src = resolveSandboxedLink(req.args.src);
			if (!src || src.is_root)
				return { ok: false, error: 'outside_sandbox' };
			let lst = lstat(src.host);
			if (!lst) return { ok: false, error: 'not_found' };
			if (lst.type == 'link')
				return { ok: false, error: 'cannot_copy_symlink' };

			let dstDir = resolveSandboxed(req.args.dst_dir, false);
			if (!dstDir) return { ok: false, error: 'outside_sandbox' };
			let dSt = stat(dstDir.host);
			if (!dSt || dSt.type != 'directory')
				return { ok: false, error: 'not_a_directory' };

			let leaf = trim('' + (req.args.new_name || src.leaf));
			if (!isSafeName(leaf))
				return { ok: false, error: 'invalid_name' };
			let dstLogical = (dstDir.logical == '/' ? '' : dstDir.logical) + '/' + leaf;
			let dstHost = dstDir.host + '/' + leaf;
			if (dstHost == src.host || substr(dstHost, 0, length(src.host) + 1) == (src.host + '/'))
				return { ok: false, error: 'invalid_destination' };
			if (lstat(dstHost))
				return { ok: false, error: 'already_exists' };

			let rc = system(['cp', '-a', src.host, dstHost]);
			return { ok: rc == 0, path: dstLogical, error: rc == 0 ? null : 'copy_failed' };
		}
	},

	move: {
		args: { src: '', dst_dir: '', new_name: '' },
		call: function(req) {
			let src = resolveSandboxedLink(req.args.src);
			if (!src) return { ok: false, error: 'outside_sandbox' };
			if (src.is_root) return { ok: false, error: 'cannot_move_root' };
			let lst = lstat(src.host);
			if (!lst) return { ok: false, error: 'not_found' };

			let dstDir = resolveSandboxed(req.args.dst_dir, false);
			if (!dstDir) return { ok: false, error: 'outside_sandbox' };
			let dSt = stat(dstDir.host);
			if (!dSt || dSt.type != 'directory')
				return { ok: false, error: 'not_a_directory' };

			let leaf = trim('' + (req.args.new_name || src.leaf));
			if (!isSafeName(leaf))
				return { ok: false, error: 'invalid_name' };
			let dstLogical = (dstDir.logical == '/' ? '' : dstDir.logical) + '/' + leaf;
			let dstHost = dstDir.host + '/' + leaf;
			if (dstHost == src.host || substr(dstHost, 0, length(src.host) + 1) == (src.host + '/'))
				return { ok: false, error: 'invalid_destination' };
			if (lstat(dstHost))
				return { ok: false, error: 'already_exists' };

			if (rename(src.host, dstHost))
				return { ok: true, path: dstLogical };
			let rc = system(['mv', src.host, dstHost]);
			return { ok: rc == 0, path: dstLogical, error: rc == 0 ? null : 'move_failed' };
		}
	},

	chmod: {
		args: { path: '', mode: '' },
		call: function(req) {
			let mode = trim('' + (req.args.mode || ''));
			if (!match(mode, /^[0-7]{3,4}$/))
				return { ok: false, error: 'invalid_mode' };
			let res = resolveSandboxedLink(req.args.path);
			if (!res || res.is_root)
				return { ok: false, error: 'outside_sandbox' };
			let lst = lstat(res.host);
			if (!lst) return { ok: false, error: 'not_found' };
			if (lst.type == 'link')
				return { ok: false, error: 'cannot_chmod_symlink' };
			let rc = system(['chmod', mode, res.host]);
			return { ok: rc == 0, path: res.logical, mode, error: rc == 0 ? null : 'chmod_failed' };
		}
	},

	compress: {
		args: { paths: [], dst_dir: '', name: '', format: 'tar.gz' },
		call: function(req) {
			let paths = req.args.paths;
			if (type(paths) != 'array' || length(paths) < 1 || length(paths) > 50)
				return { ok: false, error: 'invalid_paths' };
			let fmt = lc(trim('' + (req.args.format || 'tar.gz')));
			if (fmt != 'tar.gz' && fmt != 'zip')
				return { ok: false, error: 'unsupported_format' };
			let name = trim('' + (req.args.name || ''));
			if (!isSafeName(name))
				return { ok: false, error: 'invalid_name' };

			let dstDir = resolveSandboxed(req.args.dst_dir, false);
			if (!dstDir) return { ok: false, error: 'outside_sandbox' };
			let dSt = stat(dstDir.host);
			if (!dSt || dSt.type != 'directory')
				return { ok: false, error: 'not_a_directory' };

			let dstHost = dstDir.host + '/' + name;
			let dstLogical = (dstDir.logical == '/' ? '' : dstDir.logical) + '/' + name;
			if (lstat(dstHost))
				return { ok: false, error: 'already_exists' };

			let parentHost = null;
			let relArgs = [];
			for (let p in paths) {
				let res = resolveSandboxedLink(p);
				if (!res || res.is_root)
					return { ok: false, error: 'outside_sandbox' };
				let lst = lstat(res.host);
				if (!lst || lst.type == 'link')
					return { ok: false, error: 'invalid_source' };
				if (parentHost == null)
					parentHost = res.parent_host;
				else if (parentHost != res.parent_host)
					return { ok: false, error: 'paths_must_share_parent' };
				// Prefix ./ to prevent option injection on filenames beginning with '-'
				push(relArgs, './' + res.leaf);
			}

			if (fmt == 'zip') {
				let zipBin = trim(runCmd('command -v zip 2>/dev/null'));
				if (!length(zipBin))
					return { ok: false, error: 'zip_not_installed' };
				let cmd = 'cd ' + shQuote(parentHost) + ' && zip -qr ' + shQuote(dstHost);
				for (let a in relArgs)
					cmd += ' ' + shQuote(a);
				let rc = system(cmd + ' >/dev/null 2>&1');
				return { ok: rc == 0, path: dstLogical, error: rc == 0 ? null : 'compress_failed' };
			}

			let argv = ['tar', '-czf', dstHost, '-C', parentHost];
			for (let a in relArgs)
				push(argv, a);
			let rc = system(argv);
			return { ok: rc == 0, path: dstLogical, error: rc == 0 ? null : 'compress_failed' };
		}
	},

	extract: {
		args: { path: '', dst_dir: '' },
		call: function(req) {
			let arc = resolveSandboxed(req.args.path, false);
			if (!arc) return { ok: false, error: 'outside_sandbox' };
			let aSt = stat(arc.host);
			if (!aSt || aSt.type != 'file')
				return { ok: false, error: 'not_a_file' };

			let dstLogicalReq = trim('' + (req.args.dst_dir || ''));
			if (!length(dstLogicalReq)) {
				let idx = rindex(arc.logical, '/');
				dstLogicalReq = idx > 0 ? substr(arc.logical, 0, idx) : arc.root;
			}
			let dst = resolveSandboxed(dstLogicalReq, false);
			if (!dst) return { ok: false, error: 'outside_sandbox' };
			let dLst = lstat(dst.host);
			if (!dLst || dLst.type != 'directory')
				return { ok: false, error: 'not_a_directory' };

			let low = lc(arc.logical);
			let isTarGz = (substr(low, length(low) - 7) == '.tar.gz' || substr(low, length(low) - 4) == '.tgz');
			let isTar = (substr(low, length(low) - 4) == '.tar');
			let isZip = (substr(low, length(low) - 4) == '.zip');
			if (!isTarGz && !isTar && !isZip)
				return { ok: false, error: 'unsupported_archive' };

			if (isZip) {
				let unzipBin = trim(runCmd('command -v unzip 2>/dev/null'));
				if (!length(unzipBin))
					return { ok: false, error: 'unzip_not_installed' };
				let chk = inspectZipArchive(arc.host, dst.host);
				if (!chk.ok) return chk;
				let rc = system(['unzip', '-oq', arc.host, '-d', dst.host]);
				return { ok: rc == 0, dst_dir: dst.logical, entries: chk.entries, error: rc == 0 ? null : 'extract_failed' };
			}

			let chk = inspectTarArchive(arc.host, isTarGz, dst.host);
			if (!chk.ok) return chk;
			let rc = system(['tar', isTarGz ? '-xzf' : '-xf', arc.host, '-C', dst.host]);
			return { ok: rc == 0, dst_dir: dst.logical, entries: chk.entries, error: rc == 0 ? null : 'extract_failed' };
		}
	},

	read_stream: {
		call: function() { return { ok: true }; }
	},

	write_stream: {
		call: function() { return { ok: true }; }
	},

	disks: {
		call: function() {
			let items = [];
			let mounts = parseProcMounts();
			let bdevs = readBlockDevices(mounts);
			let bdevByMount = {};
			for (let b in bdevs) {
				if (b.mount) bdevByMount[b.mount] = b;
			}
			if (SYSROOT) {
				push(items, { device: '/dev/mmcblk0p6', mount: '/overlay', total_kb: 6291456, used_kb: 524288, avail_kb: 5767168, used_pct: 8, ejectable: false, smart: null });
				push(items, { device: 'tmpfs', mount: '/tmp', total_kb: 505000, used_kb: 8192, avail_kb: 496808, used_pct: 2, ejectable: false, smart: null });
			} else {
				let out = runCmd('df -kP 2>/dev/null');
				let lines = split(out, '\n');
				for (let i = 1; i < length(lines); i++) {
					let p = split(trim(lines[i]), /\s+/);
					if (length(p) < 6) continue;
					let mp = p[5];
					if (mp == '/' || mp == '/overlay' || mp == '/tmp' || substr(mp, 0, 4) == '/mnt' || substr(mp, 0, 4) == '/opt') {
						let bd = bdevByMount[mp];
						let ejectable = !!match(mp, /^\/(mnt|opt)\/[^\/]+/) && (!bd || !bd.is_system_disk);
						push(items, {
							device: p[0],
							total_kb: int(p[1]),
							used_kb: int(p[2]),
							avail_kb: int(p[3]),
							used_pct: int(replace(p[4], /%/g, '')),
							mount: mp,
							ejectable,
							smart: bd ? bd.smart : null
						});
					}
				}
			}
			return { ok: true, disks: items, block_devices: bdevs };
		}
	},

	disk_mount: {
		args: { device: '' },
		call: function(req) {
			let dev = trim('' + (req.args.device || ''));
			if (!match(dev, /^\/dev\/(sd[a-z][0-9]+|nvme[0-9]+n[0-9]+p[0-9]+|mmcblk[0-9]+p[0-9]+)$/))
				return { ok: false, error: 'invalid_device' };
			let mounts = parseProcMounts();
			let bdevs = readBlockDevices(mounts);
			if (mounts.byDev[dev])
				return { ok: false, error: 'already_mounted' };
			let pd = parentDiskName(dev);
			if (!pd || mounts.systemDisks[pd])
				return { ok: false, error: 'system_disk_denied' };

			let found = null;
			for (let b in bdevs) {
				if (b.device == dev) { found = b; break; }
			}
			if (!found)
				return { ok: false, error: 'device_not_found' };
			if (found.is_system_disk)
				return { ok: false, error: 'system_disk_denied' };
			if (!SAFE_FS_TYPES[found.fstype])
				return { ok: false, error: 'unsupported_filesystem' };

			let shortName = substr(dev, 5);
			let mp = '/mnt/' + shortName;
			if (SYSROOT) {
				mkdir(sp(mp), 0755);
				return { ok: true, device: dev, mount: mp, mocked: true };
			}
			system(['mkdir', '-p', mp]);
			let rc = system(['mount', dev, mp]);
			return { ok: rc == 0, device: dev, mount: mp, error: rc == 0 ? null : 'mount_failed' };
		}
	},

	disk_eject: {
		args: { mount: '' },
		call: function(req) {
			let mp = normalizePath(req.args.mount);
			if (!mp || !match(mp, /^\/(mnt|opt)\/[^\/]+/))
				return { ok: false, error: 'protected_mount' };
			let mounts = parseProcMounts();
			let info = mounts.byMount[mp];
			if (!info)
				return { ok: false, error: 'not_mounted' };
			let pd = parentDiskName(info.device);
			if (pd && mounts.systemDisks[pd])
				return { ok: false, error: 'protected_mount' };
			if (SYSROOT)
				return { ok: true, mount: mp, mocked: true };
			system(['sync']);
			let rc = system(['umount', mp]);
			return { ok: rc == 0, mount: mp, error: rc == 0 ? null : 'device_busy' };
		}
	},

	share_list: {
		call: function() {
			let c = cursor();
			let installed = !!access(sp('/etc/init.d/ksmbd'), 'r') || !!access(sp('/usr/sbin/ksmbd.mountd'), 'r');
			let enabled = (c.get('ksmbd', 'globals', 'enabled') != '0');
			let workgroup = '' + (c.get('ksmbd', 'globals', 'workgroup') || 'WORKGROUP');
			let description = '' + (c.get('ksmbd', 'globals', 'description') || 'ZWRT Share');
			let lan_ip = '' + (c.get('network', 'lan', 'ipaddr') || '192.168.10.1');
			let running = false;
			if (!SYSROOT && installed) {
				running = (system('/etc/init.d/ksmbd running >/dev/null 2>&1') == 0);
			}
			let shares = [];
			c.foreach('ksmbd', 'share', function(s) {
				push(shares, {
					section: s['.name'],
					name: '' + (s.name || s['.name']),
					path: '' + (s.path || ''),
					read_only: (s.read_only == 'yes' || s.read_only == '1'),
					guest_ok: (s.guest_ok == 'yes' || s.guest_ok == '1'),
					users: '' + (s.users || '')
				});
			});
			return { ok: true, installed, running, enabled, workgroup, description, lan_ip, shares };
		}
	},

	share_service: {
		args: { enabled: true, workgroup: 'WORKGROUP', description: 'ZWRT Share' },
		call: function(req) {
			let wg = trim('' + (req.args.workgroup || 'WORKGROUP'));
			if (!isSafeShareName(wg)) return { ok: false, error: 'invalid_workgroup' };
			let desc = substr(trim('' + (req.args.description || 'ZWRT Share')), 0, 64);
			let c = cursor();
			let gsec = null;
			c.foreach('ksmbd', 'globals', function(s) { if (!gsec) gsec = s['.name']; });
			if (!gsec) {
				gsec = 'globals';
				c.set('ksmbd', gsec, 'globals');
			}
			c.set('ksmbd', gsec, 'enabled', req.args.enabled ? '1' : '0');
			c.set('ksmbd', gsec, 'workgroup', wg);
			c.set('ksmbd', gsec, 'description', desc);
			c.commit('ksmbd');
			if (!SYSROOT && access('/etc/init.d/ksmbd', 'x')) {
				if (req.args.enabled) {
					system('/etc/init.d/ksmbd enable >/dev/null 2>&1');
					system('/etc/init.d/ksmbd restart >/dev/null 2>&1');
				} else {
					system('/etc/init.d/ksmbd stop >/dev/null 2>&1');
					system('/etc/init.d/ksmbd disable >/dev/null 2>&1');
				}
			}
			return { ok: true };
		}
	},

	share_save: {
		args: { section: '', name: '', path: '', read_only: false, guest_ok: true, users: '' },
		call: function(req) {
			let name = trim('' + (req.args.name || ''));
			if (!isSafeShareName(name)) return { ok: false, error: 'invalid_share_name' };
			let resolved = resolveSandboxed(req.args.path, false);
			if (!resolved) return { ok: false, error: 'path_outside_sandbox' };
			let st = stat(resolved.host);
			if (!st || st.type != 'directory') return { ok: false, error: 'share_path_not_directory' };

			let sec = trim('' + (req.args.section || ''));
			if (!length(sec) || !match(sec, /^[A-Za-z0-9_]+$/))
				sec = 's_' + replace(lc(name), /[^a-z0-9]/g, '_');

			let c = cursor();
			c.set('ksmbd', sec, 'share');
			c.set('ksmbd', sec, 'name', name);
			c.set('ksmbd', sec, 'path', resolved.logical);
			c.set('ksmbd', sec, 'read_only', req.args.read_only ? 'yes' : 'no');
			c.set('ksmbd', sec, 'guest_ok', req.args.guest_ok ? 'yes' : 'no');
			c.set('ksmbd', sec, 'create_mask', '0666');
			c.set('ksmbd', sec, 'dir_mask', '0777');
			let u = trim('' + (req.args.users || ''));
			if (length(u) && match(u, /^[A-Za-z0-9_,-]+$/))
				c.set('ksmbd', sec, 'users', u);
			c.commit('ksmbd');
			if (!SYSROOT && access('/etc/init.d/ksmbd', 'x'))
				system('/etc/init.d/ksmbd reload >/dev/null 2>&1');
			return { ok: true, section: sec, name, path: resolved.logical };
		}
	},

	share_delete: {
		args: { section: '' },
		call: function(req) {
			let sec = trim('' + (req.args.section || ''));
			if (!length(sec) || !match(sec, /^[A-Za-z0-9_]+$/))
				return { ok: false, error: 'invalid_section' };
			let c = cursor();
			c.delete('ksmbd', sec);
			c.commit('ksmbd');
			if (!SYSROOT && access('/etc/init.d/ksmbd', 'x'))
				system('/etc/init.d/ksmbd reload >/dev/null 2>&1');
			return { ok: true, section: sec };
		}
	},

	share_password: {
		args: { user: 'root', password: '' },
		call: function(req) {
			let user = trim('' + (req.args.user || 'root'));
			let pw = '' + (req.args.password || '');
			if (!match(user, /^[A-Za-z0-9_-]{1,32}$/))
				return { ok: false, error: 'invalid_user' };
			if (length(pw) < 4 || length(pw) > 64 || index(pw, '\n') >= 0 || index(pw, '\r') >= 0)
				return { ok: false, error: 'invalid_password' };
			if (SYSROOT)
				return { ok: true, user, mocked: true };
			if (!access('/usr/sbin/ksmbd.adduser', 'x'))
				return { ok: false, error: 'ksmbd_adduser_missing' };
			let fd = popen('ksmbd.adduser -a ' + user + ' 2>/dev/null', 'w');
			if (!fd) return { ok: false, error: 'popen_failed' };
			fd.write(pw + '\n' + pw + '\n');
			let rc = fd.close();
			if (rc == 0)
				system('/etc/init.d/ksmbd reload >/dev/null 2>&1');
			return { ok: rc == 0, error: rc == 0 ? null : 'adduser_failed' };
		}
	}
};

return { 'luci.zwrt_files': methods };
