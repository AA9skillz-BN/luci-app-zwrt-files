'use strict';

import { readfile, writefile, stat, lstat, lsdir, mkdir, unlink, rename, access, popen, realpath } from 'fs';
import { cursor } from 'uci';

const SYSROOT = getenv('ZWRT_FILES_SYSROOT') || '';
const DEFAULT_ROOTS = ['/mnt', '/opt', '/tmp', '/etc/openclash', '/www/luci-static/zwrt/wallpapers'];

function sp(p) {
	return SYSROOT ? (SYSROOT + p) : p;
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
	if (kb < 16 || kb > 2048) kb = 256;
	return kb * 1024;
}

function normalizePath(p) {
	if (type(p) != 'string' || !length(p) || substr(p, 0, 1) != '/')
		return null;
	if (index(p, '..') >= 0)
		return null;
	let parts = split(p, '/');
	let clean = [];
	for (let seg in parts) {
		if (!length(seg) || seg == '.') continue;
		push(clean, seg);
	}
	return '/' + join('/', clean);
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
		if (!length(leaf) || leaf == '.' || leaf == '..' || index(leaf, '/') >= 0)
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

function runCmd(cmd) {
	let fd = popen(cmd, 'r');
	if (!fd) return '';
	let out = fd.read('all') || '';
	fd.close();
	return out;
}

function isSafeName(s) {
	return type(s) == 'string' && length(s) >= 1 && length(s) <= 128 &&
		s != '.' && s != '..' && index(s, '/') < 0 && index(s, '\\') < 0;
}

function isSafeShareName(s) {
	return type(s) == 'string' && length(s) >= 1 && length(s) <= 48 && !!match(s, /^[A-Za-z0-9._-]+$/);
}

function devKey(st) {
	if (!st || st.dev == null) return null;
	if (type(st.dev) == 'object')
		return '' + (st.dev.major ?? '') + ':' + (st.dev.minor ?? '');
	return '' + st.dev;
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
			return { ok: true, version: '1.1.0', roots: items, max_edit_bytes: maxEditBytes() };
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
				let est = stat(full);
				if (!est) continue;
				push(entries, {
					name,
					path: (res.logical == '/' ? '' : res.logical) + '/' + name,
					type: est.type,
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
			return { ok: true, path: res.logical, size: st.size || 0, content };
		}
	},

	write_text: {
		args: { path: '', content: '' },
		call: function(req) {
			let res = resolveSandboxed(req.args.path, true);
			if (!res) return { ok: false, error: 'outside_sandbox' };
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
			let src = resolveSandboxed(req.args.path, false);
			if (!src || src.logical == src.root)
				return { ok: false, error: 'cannot_rename_root' };
			let idx = rindex(src.logical, '/');
			let dstLogical = (idx > 0 ? substr(src.logical, 0, idx) : '') + '/' + req.args.new_name;
			let dst = resolveSandboxed(dstLogical, true);
			if (!dst) return { ok: false, error: 'outside_sandbox' };
			if (!rename(src.host, dst.host))
				return { ok: false, error: 'rename_failed' };
			return { ok: true, path: dst.logical };
		}
	},

	remove: {
		args: { path: '' },
		call: function(req) {
			let res = resolveSandboxed(req.args.path, false);
			if (!res || res.logical == res.root)
				return { ok: false, error: 'cannot_delete_root' };
			let st = stat(res.host);
			if (!st) return { ok: false, error: 'not_found' };
			if (st.type == 'directory') {
				let kids = lsdir(res.host) || [];
				for (let k in kids) {
					if (k != '.' && k != '..')
						return { ok: false, error: 'directory_not_empty' };
				}
				if (SYSROOT) {
					let rc = system(['rmdir', res.host]);
					return { ok: rc == 0, error: rc == 0 ? null : 'rmdir_failed' };
				}
				let rc = system(['rmdir', res.host]);
				return { ok: rc == 0, error: rc == 0 ? null : 'rmdir_failed' };
			}
			if (!unlink(res.host))
				return { ok: false, error: 'unlink_failed' };
			return { ok: true, path: res.logical };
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
			if (SYSROOT) {
				push(items, { device: '/dev/mmcblk0p6', mount: '/overlay', total_kb: 6291456, used_kb: 524288, avail_kb: 5767168, used_pct: 8 });
				push(items, { device: 'tmpfs', mount: '/tmp', total_kb: 505000, used_kb: 8192, avail_kb: 496808, used_pct: 2 });
			} else {
				let out = runCmd('df -kP 2>/dev/null');
				let lines = split(out, '\n');
				for (let i = 1; i < length(lines); i++) {
					let p = split(trim(lines[i]), /\s+/);
					if (length(p) < 6) continue;
					let mp = p[5];
					if (mp == '/' || mp == '/overlay' || mp == '/tmp' || substr(mp, 0, 4) == '/mnt' || substr(mp, 0, 4) == '/opt') {
						push(items, {
							device: p[0],
							total_kb: int(p[1]),
							used_kb: int(p[2]),
							avail_kb: int(p[3]),
							used_pct: int(replace(p[4], /%/g, '')),
							mount: mp
						});
					}
				}
			}
			return { ok: true, disks: items };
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
