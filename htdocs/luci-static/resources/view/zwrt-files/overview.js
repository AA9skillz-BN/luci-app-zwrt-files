'use strict';
'require view';
'require rpc';
'require ui';

/*
 * ZWRT Web File Manager & ksmbd Kernel SMB3 Share Center
 * Raw binary stream upload/download via /cgi-bin/zwrt-files-io (no 100KB form cap)
 * SPDX-License-Identifier: MIT
 */

var callRoots = rpc.declare({ object: 'luci.zwrt_files', method: 'roots', expect: {} });
var callList = rpc.declare({ object: 'luci.zwrt_files', method: 'list', params: [ 'path' ], expect: {} });
var callDu = rpc.declare({ object: 'luci.zwrt_files', method: 'du', params: [ 'path' ], expect: {} });
var callReadText = rpc.declare({ object: 'luci.zwrt_files', method: 'read_text', params: [ 'path' ], expect: {} });
var callWriteText = rpc.declare({ object: 'luci.zwrt_files', method: 'write_text', params: [ 'path', 'content' ], expect: {} });
var callMkdir = rpc.declare({ object: 'luci.zwrt_files', method: 'mkdir', params: [ 'path', 'name' ], expect: {} });
var callRename = rpc.declare({ object: 'luci.zwrt_files', method: 'rename', params: [ 'path', 'new_name' ], expect: {} });
var callRemove = rpc.declare({ object: 'luci.zwrt_files', method: 'remove', params: [ 'path', 'recursive' ], expect: {} });
var callCopy = rpc.declare({ object: 'luci.zwrt_files', method: 'copy', params: [ 'src', 'dst_dir', 'new_name' ], expect: {} });
var callMove = rpc.declare({ object: 'luci.zwrt_files', method: 'move', params: [ 'src', 'dst_dir', 'new_name' ], expect: {} });
var callChmod = rpc.declare({ object: 'luci.zwrt_files', method: 'chmod', params: [ 'path', 'mode' ], expect: {} });
var callExtract = rpc.declare({ object: 'luci.zwrt_files', method: 'extract', params: [ 'path', 'dst_dir' ], expect: {} });
var callCompress = rpc.declare({ object: 'luci.zwrt_files', method: 'compress', params: [ 'paths', 'dst_dir', 'name', 'format' ], expect: {} });
var callDisks = rpc.declare({ object: 'luci.zwrt_files', method: 'disks', expect: {} });
var callDiskMount = rpc.declare({ object: 'luci.zwrt_files', method: 'disk_mount', params: [ 'device' ], expect: {} });
var callDiskEject = rpc.declare({ object: 'luci.zwrt_files', method: 'disk_eject', params: [ 'mount' ], expect: {} });
var callShareList = rpc.declare({ object: 'luci.zwrt_files', method: 'share_list', expect: {} });
var callShareService = rpc.declare({ object: 'luci.zwrt_files', method: 'share_service', params: [ 'enabled', 'workgroup', 'description' ], expect: {} });
var callShareSave = rpc.declare({ object: 'luci.zwrt_files', method: 'share_save', params: [ 'section', 'name', 'path', 'read_only', 'guest_ok', 'users' ], expect: {} });
var callShareDelete = rpc.declare({ object: 'luci.zwrt_files', method: 'share_delete', params: [ 'section' ], expect: {} });
var callSharePassword = rpc.declare({ object: 'luci.zwrt_files', method: 'share_password', params: [ 'user', 'password' ], expect: {} });

function fmtSize(bytes) {
	bytes = Number(bytes || 0);
	if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + ' GB';
	if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
	if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
	return bytes + ' B';
}

function fmtTime(ts) {
	if (!ts) return '--';
	var d = new Date(Number(ts) * 1000);
	var p = function(n) { return n < 10 ? ('0' + n) : String(n); };
	return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function streamUrl(path, includeSid) {
	var base = '/cgi-bin/zwrt-files-io?path=' + encodeURIComponent(path);
	if (includeSid && L && L.env && L.env.sessionid)
		base += '&sid=' + encodeURIComponent(L.env.sessionid);
	return base;
}

function copyText(txt, okMsg) {
	if (navigator.clipboard && navigator.clipboard.writeText) {
		navigator.clipboard.writeText(txt).then(function() {
			if (window.zwToast) window.zwToast(okMsg || '已复制', 'ok');
		});
	}
}

function escHtml(s) {
	return String(s == null ? '' : s)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function classifyFileCategory(item) {
	if (!item) return 'other';
	if (item.type === 'directory') return 'dir';
	if (item.type === 'other') return 'other';
	var name = String(item.name || '').toLowerCase();
	if (/\.(tar|gz|tgz|zip|7z|rar|xz|bz2|img|bin|ipk|iso)$/.test(name)) return 'archive';
	if (/\.(mp4|mkv|avi|mov|webm|mp3|flac|wav|m4a|jpg|jpeg|png|webp|gif|svg)$/.test(name)) return 'media';
	if (/\.(conf|cfg|yaml|yml|json|txt|md|log|sh|uc|js|css|html|xml|ini|csv)$/.test(name)) return 'text';
	return 'other';
}

function computeTreemapLayout(items, width, height) {
	var W = Math.max(1, Number(width || 720));
	var H = Math.max(1, Number(height || 260));
	var src = Array.isArray(items) ? items : [];
	var clean = [];
	var total = 0;

	for (var i = 0; i < src.length; i++) {
		var it = src[i];
		var b = Number(it && it.bytes || 0);
		if (isFinite(b) && b > 0) {
			clean.push({ item: it, bytes: b, category: classifyFileCategory(it) });
			total += b;
		}
	}
	if (!clean.length || total <= 0) return [];

	clean.sort(function(a, b) { return b.bytes - a.bytes; });
	var totalArea = W * H;
	for (var k = 0; k < clean.length; k++) {
		clean[k].area = (clean[k].bytes / total) * totalArea;
		clean[k].pct = Math.round((clean[k].bytes / total) * 1000) / 10;
	}

	function worstRatio(row, side) {
		if (!row.length || side <= 0) return Infinity;
		var sum = 0, maxA = 0, minA = Infinity;
		for (var r = 0; r < row.length; r++) {
			var a = row[r].area;
			sum += a;
			if (a > maxA) maxA = a;
			if (a < minA) minA = a;
		}
		if (sum <= 0 || minA <= 0) return Infinity;
		var s2 = side * side;
		return Math.max((s2 * maxA) / (sum * sum), (sum * sum) / (s2 * minA));
	}

	var out = [];
	var box = { x: 0, y: 0, w: W, h: H };
	var idx = 0;

	while (idx < clean.length && box.w > 0.01 && box.h > 0.01) {
		var side = Math.min(box.w, box.h);
		var row = [ clean[idx] ];
		idx++;
		while (idx < clean.length) {
			var cand = row.concat([ clean[idx] ]);
			if (worstRatio(cand, side) <= worstRatio(row, side)) {
				row = cand;
				idx++;
			} else {
				break;
			}
		}

		var rowArea = 0;
		for (var m = 0; m < row.length; m++) rowArea += row[m].area;

		if (box.w >= box.h) {
			var stripW = Math.min(box.w, rowArea / box.h);
			var cy = box.y;
			for (var p = 0; p < row.length; p++) {
				var rh = (p === row.length - 1) ? Math.max(0.1, (box.y + box.h) - cy) : (stripW > 0 ? row[p].area / stripW : 0);
				out.push({
					item: row[p].item,
					category: row[p].category,
					pct: row[p].pct,
					x: Math.round(box.x * 10) / 10,
					y: Math.round(cy * 10) / 10,
					w: Math.max(0.1, Math.round(stripW * 10) / 10),
					h: Math.max(0.1, Math.round(rh * 10) / 10)
				});
				cy += rh;
			}
			box.x += stripW;
			box.w = Math.max(0, box.w - stripW);
		} else {
			var stripH = Math.min(box.h, rowArea / box.w);
			var cx = box.x;
			for (var q = 0; q < row.length; q++) {
				var rw = (q === row.length - 1) ? Math.max(0.1, (box.x + box.w) - cx) : (stripH > 0 ? row[q].area / stripH : 0);
				out.push({
					item: row[q].item,
					category: row[q].category,
					pct: row[q].pct,
					x: Math.round(cx * 10) / 10,
					y: Math.round(box.y * 10) / 10,
					w: Math.max(0.1, Math.round(rw * 10) / 10),
					h: Math.max(0.1, Math.round(stripH * 10) / 10)
				});
				cx += rw;
			}
			box.y += stripH;
			box.h = Math.max(0, box.h - stripH);
		}
	}

	return out;
}

function truncateVisual(s, maxUnits) {
	s = String(s || '');
	var used = 0;
	var out = '';
	for (var i = 0; i < s.length; i++) {
		var w = s.charCodeAt(i) > 0x2e7f ? 1.85 : 1;
		if (used + w > maxUnits)
			return out ? (out + '…') : s.slice(0, 1);
		out += s[i];
		used += w;
	}
	return s;
}

function renderTreemapSvg(rects, width, height) {
	var W = Number(width || 720);
	var H = Number(height || 260);
	var tilesSvg = '';

	for (var i = 0; i < (rects || []).length; i++) {
		var r = rects[i];
		var it = r.item || {};
		var isDir = it.type === 'directory' && it.drillable !== false;
		var tx = (r.x + 1.5).toFixed(1);
		var ty = (r.y + 1.5).toFixed(1);
		var tw = Math.max(1, r.w - 3).toFixed(1);
		var th = Math.max(1, r.h - 3).toFixed(1);
		var name = String(it.name || '');
		var badge = it.is_mount ? ' [挂载盘]' : (isDir ? '/' : '');
		var aria = name + badge + ' · ' + fmtSize(it.bytes) + ' (' + r.pct + '%)' + (isDir ? ' · 点击下钻' : '');

		var labelSvg = '';
		if (r.w >= 62 && r.h >= 28) {
			var maxUnits = Math.max(4, (r.w - 16) / 6.8);
			var disp = truncateVisual(name + badge, maxUnits);
			var inner = '<text class="zf2-tm-name" x="7" y="16.5">' + escHtml(disp) + '</text>';
			if (r.w >= 88 && r.h >= 44) {
				var szLine = truncateVisual(fmtSize(it.bytes) + ' · ' + r.pct + '%', Math.max(6, (r.w - 16) / 5.9));
				inner += '<text class="zf2-tm-size" x="7" y="31.5">' + escHtml(szLine) + '</text>';
			}
			labelSvg = '<svg x="' + tx + '" y="' + ty + '" width="' + tw + '" height="' + th + '" overflow="hidden">' + inner + '</svg>';
		}

		tilesSvg += '<g class="zf2-tm-tile is-cat-' + escHtml(r.category) + (isDir ? ' is-drillable' : '') + '" tabindex="0" role="button" data-tidx="' + i + '" aria-label="' + escHtml(aria) + '">' +
			'<rect class="zf2-tm-rect" x="' + tx + '" y="' + ty + '" width="' + tw + '" height="' + th + '" rx="6"/>' +
			labelSvg +
			'</g>';
	}

	return '<svg class="zf2-tm-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="目录空间占用树图">' +
		tilesSvg +
		'</svg>';
}

function buildUploadSparkline(samples, width, height) {
	var w = Number(width || 120);
	var h = Number(height || 24);
	var pad = 2;
	var usableH = Math.max(2, h - pad * 2);
	var vals = [];
	var peak = 0;

	if (Array.isArray(samples)) {
		for (var i = 0; i < samples.length; i++) {
			var v = Number(samples[i] && samples[i].bps);
			if (isFinite(v) && v >= 0) {
				vals.push(v);
				if (v > peak) peak = v;
			}
		}
	}
	if (!vals.length)
		return { hasPoint: false, lineD: '', areaD: '', peakBps: 0 };

	var denom = peak > 0 ? peak : 1;
	var toY = function(v) {
		return Math.round((pad + (1 - v / denom) * usableH) * 10) / 10;
	};

	if (vals.length === 1) {
		var y = toY(vals[0]);
		var lineD = 'M0,' + y + ' L' + w + ',' + y;
		var areaD = lineD + ' L' + w + ',' + h + ' L0,' + h + ' Z';
		return { hasPoint: true, lineD: lineD, areaD: areaD, peakBps: peak };
	}

	var segs = [];
	var lastX = w;
	for (var j = 0; j < vals.length; j++) {
		var x = Math.round(((j / (vals.length - 1)) * w) * 10) / 10;
		var py = toY(vals[j]);
		segs.push((j === 0 ? 'M' : 'L') + x + ',' + py);
		lastX = x;
	}
	var linePath = segs.join(' ');
	var areaPath = linePath + ' L' + lastX + ',' + h + ' L0,' + h + ' Z';
	return { hasPoint: true, lineD: linePath, areaD: areaPath, peakBps: peak };
}

return view.extend({
	escHtml: escHtml,
	classifyFileCategory: classifyFileCategory,
	computeTreemapLayout: computeTreemapLayout,
	renderTreemapSvg: renderTreemapSvg,
	buildUploadSparkline: buildUploadSparkline,

	load: function() {
		return Promise.all([
			callRoots().catch(function() { return { ok: false, roots: [] }; }),
			callDisks().catch(function() { return { ok: false, disks: [] }; }),
			callShareList().catch(function() { return { ok: false, shares: [] }; })
		]);
	},

	render: function(loaded) {
		if (!document.getElementById('zwrt-files-css')) {
			var link = document.createElement('link');
			link.id = 'zwrt-files-css';
			link.rel = 'stylesheet';
			link.href = L.resource('view/zwrt-files/overview.css') + '?v=1.2.0';
			document.head.appendChild(link);
		}

		var rootsInfo = (loaded && loaded[0]) || { roots: [] };
		var disksInfo = (loaded && loaded[1]) || { disks: [] };
		var shareInfo = (loaded && loaded[2]) || { shares: [] };
		var activeTab = 'files';

		var availRoots = (rootsInfo.roots || []).filter(function(r) { return r.exists; });
		var curPath = (availRoots[0] && availRoots[0].path) || '/tmp';
		var curEntries = [];
		var curRoot = curPath;
		var selectedPaths = {};
		var tmPath = curPath;
		var tmCache = null;
		var tmReqId = 0;

		var root = E('div', { 'class': 'zf2-page' });
		var bodyHost = E('div', { 'class': 'zf2-body' });

		var tabDefs = [
			{ id: 'files', label: '文件浏览与流式传输' },
			{ id: 'share', label: 'ksmbd 局域网共享' },
			{ id: 'disks', label: '存储与白名单目录' }
		];
		var tabBtns = tabDefs.map(function(t) {
			return E('button', {
				'type': 'button',
				'class': 'zf2-tab' + (t.id === activeTab ? ' is-active' : ''),
				'data-t': t.id,
				'click': function() {
					activeTab = t.id;
					tabBtns.forEach(function(b) { b.classList.toggle('is-active', b.getAttribute('data-t') === activeTab); });
					paintTab();
				}
			}, t.label);
		});

		function loadDir(path) {
			return callList(path).then(function(res) {
				if (!res || !res.ok) {
					if (window.zwToast) window.zwToast('无法读取目录：' + ((res && res.error) || '权限受限'), 'error');
					return;
				}
				curPath = res.path;
				curRoot = res.root || curPath;
				curEntries = res.entries || [];
				selectedPaths = {};
				paintFilesTab();
			});
		}

		function uploadRawFile(file, progEl) {
			var targetPath = (curPath === '/' ? '' : curPath) + '/' + file.name;
			var xhr = new XMLHttpRequest();
			var startMs = Date.now();
			var lastMs = startMs;
			var lastLoaded = 0;
			var rateSamples = [];
			var curBps = 0;

			xhr.open('POST', streamUrl(targetPath, false), true);
			if (L && L.env && L.env.sessionid)
				xhr.setRequestHeader('X-ZWRT-Session', L.env.sessionid);
			xhr.setRequestHeader('Content-Type', 'application/octet-stream');
			xhr.upload.onprogress = function(ev) {
				if (ev.lengthComputable && progEl) {
					var nowMs = Date.now();
					var dtMs = nowMs - lastMs;
					if (dtMs >= 150 || rateSamples.length === 0) {
						var dBytes = Math.max(0, ev.loaded - lastLoaded);
						curBps = dtMs > 0 ? (dBytes / (dtMs / 1000)) : 0;
						rateSamples.push({ ts: nowMs, bps: curBps });
						if (rateSamples.length > 24) rateSamples.shift();
						lastMs = nowMs;
						lastLoaded = ev.loaded;
					}
					var pct = Math.min(100, Math.round((ev.loaded / Math.max(1, ev.total)) * 100));
					var remBytes = Math.max(0, ev.total - ev.loaded);
					var etaTxt = curBps > 100 ? (' · 剩余约 ' + Math.max(1, Math.round(remBytes / curBps)) + 's') : '';
					var sp = buildUploadSparkline(rateSamples, 120, 24);
					progEl.hidden = false;
					progEl.innerHTML = '' +
						'<div class="zf2-up-head">' +
						'<span class="zf2-up-name">正在流式上传 <strong>' + escHtml(file.name) + '</strong></span>' +
						'<span class="zf2-up-stat">' + pct + '% · ' + escHtml(fmtSize(curBps) + '/s' + etaTxt) + '</span>' +
						'</div>' +
						'<div class="zf2-up-body">' +
						'<div class="zf2-up-bar-col">' +
						'<div class="zf2-dbar"><i style="width:' + pct + '%"></i></div>' +
						'<div class="zf2-up-sub">' + escHtml(fmtSize(ev.loaded) + ' / ' + fmtSize(ev.total)) + '</div>' +
						'</div>' +
						'<svg class="zf2-up-spark" viewBox="0 0 120 24" width="120" height="24" aria-hidden="true">' +
						(sp.hasPoint ? ('<path class="zf2-up-spark-area" d="' + sp.areaD + '"/><path class="zf2-up-spark-line" d="' + sp.lineD + '"/>') : '') +
						'</svg>' +
						'</div>';
				}
			};
			xhr.onload = function() {
				if (progEl) progEl.hidden = true;
				var resp = {};
				try { resp = JSON.parse(xhr.responseText || '{}'); } catch (e) {}
				if (xhr.status === 200 && resp.ok) {
					var elapsedSec = Math.max(0.1, (Date.now() - startMs) / 1000);
					var avgBps = (resp.bytes || file.size || 0) / elapsedSec;
					tmCache = null;
					if (window.zwToast) window.zwToast('上传成功：' + file.name + ' (' + fmtSize(resp.bytes) + ' · 均值 ' + fmtSize(avgBps) + '/s)', 'ok');
					loadDir(curPath);
				} else {
					if (window.zwToast) window.zwToast('上传失败：' + (resp.error || ('HTTP ' + xhr.status)), 'error');
				}
			};
			xhr.onerror = function() {
				if (progEl) progEl.hidden = true;
				if (window.zwToast) window.zwToast('上传网络中断', 'error');
			};
			xhr.send(file);
		}

		function openEditor(filePath) {
			callReadText(filePath).then(function(res) {
				if (!res || !res.ok) {
					var errMsg = (res && res.error === 'binary_file')
						? '检测到二进制文件，请使用下载功能，避免文本编辑损坏文件'
						: ('无法打开文本：' + ((res && res.error) || '文件过大或不可读'));
					if (window.zwToast) window.zwToast(errMsg, 'warn');
					return;
				}
				var ta = E('textarea', { 'class': 'zf2-editor', 'spellcheck': 'false' }, res.content || '');
				var saveBtn = E('button', {
					'type': 'button',
					'class': 'btn cbi-button-apply',
					'click': function() {
						saveBtn.disabled = true;
						saveBtn.textContent = '保存中…';
						callWriteText(filePath, ta.value).then(function(r) {
							if (!r || !r.ok) {
								saveBtn.disabled = false;
								saveBtn.textContent = '保存文件';
								if (window.zwToast) window.zwToast('保存失败：' + ((r && r.error) || ''), 'error');
								return;
							}
							ui.hideModal();
							tmCache = null;
							if (window.zwToast) window.zwToast('文件已保存 (' + fmtSize(r.bytes) + ')', 'ok');
							loadDir(curPath);
						});
					}
				}, '保存文件');

				ui.showModal('编辑文本 · ' + filePath, [
					ta,
					E('div', { 'class': 'right', 'style': 'margin-top:12px' }, [
						E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, '取消'),
						' ',
						saveBtn
					])
				]);
			});
		}

		function paintFilesTab() {
			bodyHost.innerHTML = '';
			var progEl = E('div', { 'class': 'zf2-progress', 'hidden': 'hidden' }, '');
			var fileInput = E('input', { 'type': 'file', 'style': 'display:none' });
			fileInput.addEventListener('change', function() {
				if (fileInput.files && fileInput.files[0]) {
					uploadRawFile(fileInput.files[0], progEl);
					fileInput.value = '';
				}
			});

			var rootBar = E('div', { 'class': 'zf2-roots' }, (rootsInfo.roots || []).map(function(r) {
				var active = curPath === r.path || curPath.indexOf(r.path + '/') === 0;
				return E('button', {
					'type': 'button',
					'class': 'zf2-root-pill' + (active ? ' is-active' : '') + (!r.exists ? ' is-missing' : ''),
					'disabled': !r.exists ? 'disabled' : null,
					'click': function() { loadDir(r.path); }
				}, r.path);
			}));

			var parentPath = null;
			if (curPath !== curRoot && curPath.indexOf('/') >= 0) {
				var idx = curPath.lastIndexOf('/');
				var cand = idx > 0 ? curPath.slice(0, idx) : '/';
				if (cand === curRoot || cand.indexOf(curRoot + '/') === 0)
					parentPath = cand;
			}

			var actionBar = E('div', { 'class': 'zf2-bar' }, [
				E('div', { 'class': 'zf2-path' }, [
					parentPath ? E('button', { 'type': 'button', 'class': 'btn', 'click': function() { loadDir(parentPath); } }, '← 上级') : '',
					E('code', {}, curPath)
				]),
				E('div', { 'class': 'zf2-acts' }, [
					fileInput,
					E('button', { 'type': 'button', 'class': 'btn cbi-button-apply', 'click': function() { fileInput.click(); } }, '流式上传文件'),
					E('button', {
						'type': 'button',
						'class': 'btn',
						'click': function() {
							var fInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'placeholder': '输入新文件名（如 notes.txt）' });
							ui.showModal('新建文件', [
								fInp,
								E('div', { 'class': 'right', 'style': 'margin-top:12px' }, [
									E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, '取消'),
									' ',
									E('button', {
										'type': 'button',
										'class': 'btn cbi-button-apply',
										'click': function() {
											var nm = (fInp.value || '').trim();
											if (!nm) return;
											if (curEntries.some(function(e) { return e.name === nm; })) {
												if (window.zwToast) window.zwToast('已存在同名文件：' + nm + '，请换一个文件名或直接编辑原文件', 'warn');
												return;
											}
											var fp = (curPath === '/' ? '' : curPath) + '/' + nm;
											callWriteText(fp, '').then(function(r) {
												ui.hideModal();
												if (r && r.ok) {
													tmCache = null;
													loadDir(curPath).then(function() { openEditor(fp); });
												} else if (window.zwToast) {
													window.zwToast('创建失败：' + ((r && r.error) || ''), 'error');
												}
											});
										}
									}, '创建并编辑')
								])
							]);
						}
					}, '+ 新建文件'),
					E('button', {
						'type': 'button',
						'class': 'btn',
						'click': function() {
							var nInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'placeholder': '输入新文件夹名称' });
							ui.showModal('新建文件夹', [
								nInp,
								E('div', { 'class': 'right', 'style': 'margin-top:12px' }, [
									E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, '取消'),
									' ',
									E('button', {
										'type': 'button',
										'class': 'btn cbi-button-apply',
										'click': function() {
											var nm = (nInp.value || '').trim();
											if (!nm) return;
											callMkdir(curPath, nm).then(function(r) {
												ui.hideModal();
												if (r && r.ok) {
													tmCache = null;
													if (window.zwToast) window.zwToast('已创建目录：' + nm, 'ok');
													loadDir(curPath);
												} else if (window.zwToast) {
													window.zwToast('创建失败：' + ((r && r.error) || ''), 'error');
												}
											});
										}
									}, '创建')
								])
							]);
						}
					}, '+ 新建文件夹')
				])
			]);

			var selKeys = Object.keys(selectedPaths).filter(function(k) { return !!selectedPaths[k]; });
			var batchBar = selKeys.length ? E('div', { 'class': 'zf2-batch-bar' }, [
				E('span', {}, '已选 ' + selKeys.length + ' 项'),
				E('div', { 'class': 'zf2-acts' }, [
					E('button', {
						'type': 'button',
						'class': 'btn',
						'click': function() {
							var nInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': 'archive-' + Math.floor(Date.now() / 1000) + '.tar.gz' });
							ui.showModal('批量压缩为 .tar.gz', [
								nInp,
								E('div', { 'class': 'right', 'style': 'margin-top:12px' }, [
									E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, '取消'),
									' ',
									E('button', {
										'type': 'button',
										'class': 'btn cbi-button-apply',
										'click': function() {
											var nm = (nInp.value || '').trim();
											if (!nm) return;
											callCompress(selKeys, curPath, nm, 'tar.gz').then(function(r) {
												ui.hideModal();
												if (r && r.ok) { tmCache = null; if (window.zwToast) window.zwToast('已压缩：' + nm, 'ok'); loadDir(curPath); }
												else if (window.zwToast) window.zwToast('压缩失败：' + ((r && r.error) || ''), 'error');
											});
										}
									}, '开始压缩')
								])
							]);
						}
					}, '批量压缩 .tar.gz'),
					E('button', {
						'type': 'button',
						'class': 'btn',
						'click': function() {
							var dInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': curPath, 'placeholder': '目标沙箱目录（如 /mnt/docs）' });
							ui.showModal('批量移动到目录', [
								dInp,
								E('div', { 'class': 'right', 'style': 'margin-top:12px' }, [
									E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, '取消'),
									' ',
									E('button', {
										'type': 'button',
										'class': 'btn cbi-button-apply',
										'click': function() {
											var dst = (dInp.value || '').trim();
											if (!dst) return;
											Promise.all(selKeys.map(function(p) { return callMove(p, dst, '').catch(function() { return { ok: false, error: 'rpc_error' }; }); })).then(function(results) {
												ui.hideModal();
												tmCache = null;
												var okCnt = results.filter(function(r) { return r && r.ok; }).length;
												var failCnt = results.length - okCnt;
												if (window.zwToast) {
													if (failCnt > 0) window.zwToast('批量移动完成：成功 ' + okCnt + ' 项，' + failCnt + ' 项失败', okCnt > 0 ? 'warn' : 'error');
													else window.zwToast('批量移动完成 (' + okCnt + ' 项)', 'ok');
												}
												loadDir(curPath);
											});
										}
									}, '确认移动')
								])
							]);
						}
					}, '批量移动'),
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button-negative',
						'click': function() {
							ui.showModal('确认批量删除', [
								E('p', {}, '确定要删除所选的 ' + selKeys.length + ' 个项目（含非空子目录）吗？此操作不可撤销。'),
								E('div', { 'class': 'right', 'style': 'margin-top:12px' }, [
									E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, '取消'),
									' ',
									E('button', {
										'type': 'button',
										'class': 'btn cbi-button-negative',
										'click': function() {
											Promise.all(selKeys.map(function(p) { return callRemove(p, true).catch(function() { return { ok: false, error: 'rpc_error' }; }); })).then(function(results) {
												ui.hideModal();
												tmCache = null;
												var okCnt = results.filter(function(r) { return r && r.ok; }).length;
												var failCnt = results.length - okCnt;
												if (window.zwToast) {
													if (failCnt > 0) window.zwToast('批量删除完成：成功 ' + okCnt + ' 项，' + failCnt + ' 项失败', okCnt > 0 ? 'warn' : 'error');
													else window.zwToast('批量删除完成 (' + okCnt + ' 项)', 'ok');
												}
												loadDir(curPath);
											});
										}
									}, '确认删除')
								])
							]);
						}
					}, '批量删除')
				])
			]) : null;

			var tbl = E('div', { 'class': 'zf2-list' });
			if (!curEntries.length) {
				tbl.appendChild(E('div', { 'class': 'zf2-empty' }, '空目录 — 可点击右上角“流式上传文件”或直接拖拽文件到此区域'));
			} else {
				curEntries.forEach(function(item) {
					var isDir = item.type === 'directory';
					var isLink = !!item.is_link || item.type === 'link';
					var isArch = !isDir && !isLink && /\.(tar\.gz|tgz|tar|zip)$/i.test(item.name || '');
					var rowActs = [];
					if (isDir) {
						rowActs.push(E('button', { 'type': 'button', 'class': 'btn', 'click': function() { loadDir(item.path); } }, '打开'));
					} else if (!isLink) {
						if (item.size <= (rootsInfo.max_edit_bytes || 262144))
							rowActs.push(E('button', { 'type': 'button', 'class': 'btn', 'click': function() { openEditor(item.path); } }, '编辑'));
						if (isArch) {
							rowActs.push(E('button', {
								'type': 'button',
								'class': 'btn',
								'click': function() {
									callExtract(item.path, curPath).then(function(r) {
										if (r && r.ok) { tmCache = null; if (window.zwToast) window.zwToast('解压成功 (' + (r.entries || 0) + ' 项)', 'ok'); loadDir(curPath); }
										else if (window.zwToast) window.zwToast('解压失败：' + ((r && r.error) || ''), 'error');
									});
								}
							}, '解压'));
						}
						rowActs.push(E('a', { 'class': 'btn', 'href': streamUrl(item.path, true), 'download': item.name }, '下载'));
					}
					if (!isLink) {
						rowActs.push(E('button', {
							'type': 'button',
							'class': 'btn',
							'click': function() {
								var dInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': curPath });
								var nInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': item.name + '.copy' });
								ui.showModal('复制到目录', [
									E('div', { 'class': 'zf2-form' }, [
										E('div', { 'class': 'zf2-field' }, [ E('label', {}, '目标目录'), dInp ]),
										E('div', { 'class': 'zf2-field' }, [ E('label', {}, '目标名称'), nInp ])
									]),
									E('div', { 'class': 'right', 'style': 'margin-top:12px' }, [
										E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, '取消'),
										' ',
										E('button', {
											'type': 'button',
											'class': 'btn cbi-button-apply',
											'click': function() {
												callCopy(item.path, dInp.value.trim(), nInp.value.trim()).then(function(r) {
													ui.hideModal();
													if (r && r.ok) { tmCache = null; if (window.zwToast) window.zwToast('已复制', 'ok'); loadDir(curPath); }
													else if (window.zwToast) window.zwToast('复制失败：' + ((r && r.error) || ''), 'error');
												});
											}
										}, '复制')
									])
								]);
							}
						}, '复制'));
						rowActs.push(E('button', {
							'type': 'button',
							'class': 'btn',
							'click': function() {
								var mInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': item.mode || (isDir ? '0755' : '0644') });
								ui.showModal('修改权限 (chmod)', [
									mInp,
									E('div', { 'class': 'right', 'style': 'margin-top:12px' }, [
										E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, '取消'),
										' ',
										E('button', {
											'type': 'button',
											'class': 'btn cbi-button-apply',
											'click': function() {
												callChmod(item.path, mInp.value.trim()).then(function(r) {
													ui.hideModal();
													if (r && r.ok) { if (window.zwToast) window.zwToast('权限已更新为 ' + r.mode, 'ok'); loadDir(curPath); }
													else if (window.zwToast) window.zwToast('修改失败：' + ((r && r.error) || ''), 'error');
												});
											}
										}, '确定')
									])
								]);
							}
						}, '权限'));
					}
					rowActs.push(E('button', {
						'type': 'button',
						'class': 'btn',
						'click': function() {
							var dInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': curPath });
							var nInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': item.name });
							ui.showModal('移动 / 重命名', [
								E('div', { 'class': 'zf2-form' }, [
									E('div', { 'class': 'zf2-field' }, [ E('label', {}, '目标目录'), dInp ]),
									E('div', { 'class': 'zf2-field' }, [ E('label', {}, '目标名称'), nInp ])
								]),
								E('div', { 'class': 'right', 'style': 'margin-top:12px' }, [
									E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, '取消'),
									' ',
									E('button', {
										'type': 'button',
										'class': 'btn cbi-button-apply',
										'click': function() {
											var dst = (dInp.value || '').trim();
											var nv = (nInp.value || '').trim();
											if (!nv) { ui.hideModal(); return; }
											var pCall = (dst === curPath) ? callRename(item.path, nv) : callMove(item.path, dst, nv);
											pCall.then(function(r) {
												ui.hideModal();
												if (r && r.ok) { tmCache = null; loadDir(curPath); }
												else if (window.zwToast) window.zwToast('操作失败：' + ((r && r.error) || ''), 'error');
											});
										}
									}, '确定')
								])
							]);
						}
					}, '移动/改名'));
					rowActs.push(E('button', {
						'type': 'button',
						'class': 'btn cbi-button-negative',
						'click': function() {
							callRemove(item.path, false).then(function(r) {
								if (r && r.ok) {
									tmCache = null;
									if (window.zwToast) window.zwToast('已删除：' + item.name, 'ok');
									loadDir(curPath);
								} else if (r && r.error === 'directory_not_empty') {
									ui.showModal('确认递归删除非空目录', [
										E('p', {}, '目录「' + item.name + '」非空。确认要递归删除该目录及其全部内容吗？此操作不可恢复。'),
										E('div', { 'class': 'right', 'style': 'margin-top:12px' }, [
											E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, '取消'),
											' ',
											E('button', {
												'type': 'button',
												'class': 'btn cbi-button-negative',
												'click': function() {
													callRemove(item.path, true).then(function(r2) {
														ui.hideModal();
														if (r2 && r2.ok) { tmCache = null; if (window.zwToast) window.zwToast('已递归删除：' + item.name, 'ok'); loadDir(curPath); }
														else if (window.zwToast) window.zwToast('删除失败：' + ((r2 && r2.error) || ''), 'error');
													});
												}
											}, '确认递归删除')
										])
									]);
								} else if (window.zwToast) {
									window.zwToast('删除失败：' + ((r && r.error) || ''), 'error');
								}
							});
						}
					}, '删除'));

					var selCb = E('input', { 'type': 'checkbox', 'checked': selectedPaths[item.path] ? 'checked' : null, 'aria-label': '选择 ' + item.name });
					selCb.addEventListener('change', function() {
						if (selCb.checked) selectedPaths[item.path] = true;
						else delete selectedPaths[item.path];
						paintFilesTab();
					});

					tbl.appendChild(E('div', { 'class': 'zf2-row' }, [
						E('div', { 'class': 'zf2-row-main' }, [
							selCb,
							E('span', { 'class': 'zf2-ico ' + (isDir ? 'is-dir' : 'is-file') }, isDir ? 'DIR' : (isLink ? 'LINK' : 'FILE')),
							isDir
								? E('button', { 'type': 'button', 'class': 'zf2-link', 'click': function() { loadDir(item.path); } }, item.name)
								: E('span', { 'class': 'zf2-fname' }, item.name)
						]),
						E('div', { 'class': 'zf2-row-meta' }, [
							item.mode ? E('span', {}, item.mode) : '',
							E('span', {}, isDir ? '目录' : (isLink ? '软链' : fmtSize(item.size))),
							E('span', {}, fmtTime(item.mtime))
						]),
						E('div', { 'class': 'zf2-row-acts' }, rowActs)
					]));
				});
			}

			tbl.addEventListener('dragover', function(ev) { ev.preventDefault(); tbl.classList.add('is-drag'); });
			tbl.addEventListener('dragleave', function() { tbl.classList.remove('is-drag'); });
			tbl.addEventListener('drop', function(ev) {
				ev.preventDefault();
				tbl.classList.remove('is-drag');
				if (ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0])
					uploadRawFile(ev.dataTransfer.files[0], progEl);
			});

			bodyHost.appendChild(rootBar);
			bodyHost.appendChild(actionBar);
			if (batchBar) bodyHost.appendChild(batchBar);
			bodyHost.appendChild(progEl);
			bodyHost.appendChild(tbl);
		}

		function paintShareTab() {
			bodyHost.innerHTML = '';
			var s = shareInfo || {};
			var enCb = E('input', { 'type': 'checkbox', 'checked': s.enabled ? 'checked' : null });
			var wgInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': s.workgroup || 'WORKGROUP' });
			var descInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': s.description || 'ZWRT Share' });

			var svcCard = E('div', { 'class': 'zf2-card' }, [
				E('div', { 'class': 'zf2-card-head' }, [
					E('h4', {}, 'ksmbd 内核态 SMB3 服务'),
					E('span', { 'class': 'zf2-pill ' + (s.running ? 'is-ok' : 'is-muted') },
						!s.installed ? '未安装 ksmbd-server' : (s.running ? '运行中 (SMB3)' : '未运行'))
				]),
				E('div', { 'class': 'zf2-grid-3' }, [
					E('label', { 'class': 'cbi-checkbox' }, [ enCb, E('span', {}, '启用 ksmbd 共享服务') ]),
					E('div', { 'class': 'zf2-field' }, [ E('label', {}, '工作组'), wgInp ]),
					E('div', { 'class': 'zf2-field' }, [ E('label', {}, '设备描述'), descInp ])
				]),
				E('div', { 'class': 'zf2-acts' }, [
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button-apply',
						'click': function() {
							callShareService(!!enCb.checked, wgInp.value, descInp.value).then(function(r) {
								if (r && r.ok) {
									if (window.zwToast) window.zwToast('ksmbd 服务配置已生效', 'ok');
									callShareList().then(function(fresh) { shareInfo = fresh; paintShareTab(); });
								}
							});
						}
					}, '保存服务设置'),
					E('button', {
						'type': 'button',
						'class': 'btn',
						'click': function() {
							var uInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': 'root' });
							var pInp = E('input', { 'type': 'password', 'class': 'cbi-input-text', 'placeholder': '输入 SMB 登录密码（4–64 位）' });
							ui.showModal('设置 ksmbd 账户密码', [
								E('div', { 'class': 'zf2-form' }, [
									E('div', { 'class': 'zf2-field' }, [ E('label', {}, '用户名'), uInp ]),
									E('div', { 'class': 'zf2-field' }, [ E('label', {}, '密码'), pInp ])
								]),
								E('div', { 'class': 'right', 'style': 'margin-top:12px' }, [
									E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, '取消'),
									' ',
									E('button', {
										'type': 'button',
										'class': 'btn cbi-button-apply',
										'click': function() {
											callSharePassword(uInp.value, pInp.value).then(function(r) {
												ui.hideModal();
												if (window.zwToast) window.zwToast(r && r.ok ? 'SMB 密码已更新' : ('设置失败：' + ((r && r.error) || '')), r && r.ok ? 'ok' : 'error');
											});
										}
									}, '保存密码')
								])
							]);
						}
					}, '设置 SMB 密码'),
					E('button', {
						'type': 'button',
						'class': 'btn',
						'click': function() { openShareModal(null); }
					}, '+ 新增共享目录')
				])
			]);

			function openShareModal(sh) {
				sh = sh || { section: '', name: 'share', path: '/mnt', read_only: false, guest_ok: true, users: '' };
				var nInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': sh.name });
				var pInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': sh.path, 'placeholder': '必须在授权白名单目录内（如 /mnt 或 /opt）' });
				var roCb = E('input', { 'type': 'checkbox', 'checked': sh.read_only ? 'checked' : null });
				var gCb = E('input', { 'type': 'checkbox', 'checked': sh.guest_ok ? 'checked' : null });
				var uInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': sh.users || '', 'placeholder': '留空或填 root' });
				ui.showModal(sh.section ? '编辑共享目录' : '新增共享目录', [
					E('div', { 'class': 'zf2-form' }, [
						E('div', { 'class': 'zf2-field' }, [ E('label', {}, '共享名'), nInp ]),
						E('div', { 'class': 'zf2-field' }, [ E('label', {}, '本地路径'), pInp ]),
						E('div', { 'class': 'zf2-field' }, [ E('label', {}, '允许用户'), uInp ]),
						E('label', { 'class': 'cbi-checkbox' }, [ gCb, E('span', {}, '允许访客免密访问 (guest ok)') ]),
						E('label', { 'class': 'cbi-checkbox' }, [ roCb, E('span', {}, '仅只读访问 (read only)') ])
					]),
					E('div', { 'class': 'right', 'style': 'margin-top:12px' }, [
						E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, '取消'),
						' ',
						E('button', {
							'type': 'button',
							'class': 'btn cbi-button-apply',
							'click': function() {
								callShareSave(sh.section || '', nInp.value, pInp.value, !!roCb.checked, !!gCb.checked, uInp.value).then(function(r) {
									if (!r || !r.ok) {
										if (window.zwToast) window.zwToast('保存失败：' + ((r && r.error) || ''), 'error');
										return;
									}
									ui.hideModal();
									if (window.zwToast) window.zwToast('共享目录已生效', 'ok');
									callShareList().then(function(fresh) { shareInfo = fresh; paintShareTab(); });
								});
							}
						}, '保存并重载')
					])
				]);
			}

			var shareList = E('div', { 'class': 'zf2-list' });
			var shares = s.shares || [];
			if (!shares.length) {
				shareList.appendChild(E('div', { 'class': 'zf2-empty' }, '尚未配置局域网共享目录，点击“+ 新增共享目录”即可把 eMMC / USB 存储共享给电脑与手机'));
			} else {
				shares.forEach(function(sh) {
					var winAddr = '\\\\' + (s.lan_ip || '192.168.10.1') + '\\' + sh.name;
					var macAddr = 'smb://' + (s.lan_ip || '192.168.10.1') + '/' + sh.name;
					shareList.appendChild(E('div', { 'class': 'zf2-row' }, [
						E('div', { 'class': 'zf2-row-main' }, [
							E('strong', {}, sh.name),
							E('code', {}, sh.path),
							E('span', { 'class': 'zf2-pill' }, sh.read_only ? '只读' : '可读写'),
							E('span', { 'class': 'zf2-pill' }, sh.guest_ok ? '访客可进' : '需认证')
						]),
						E('div', { 'class': 'zf2-row-acts' }, [
							E('button', { 'type': 'button', 'class': 'btn', 'click': function() { copyText(winAddr, '已复制 Windows 路径：' + winAddr); } }, '复制 Win 路径'),
							E('button', { 'type': 'button', 'class': 'btn', 'click': function() { copyText(macAddr, '已复制 macOS 路径：' + macAddr); } }, '复制 Mac 路径'),
							E('button', { 'type': 'button', 'class': 'btn', 'click': function() { openShareModal(sh); } }, '编辑'),
							E('button', {
								'type': 'button',
								'class': 'btn cbi-button-negative',
								'click': function() {
									callShareDelete(sh.section).then(function() {
										callShareList().then(function(fresh) { shareInfo = fresh; paintShareTab(); });
									});
								}
							}, '删除')
						])
					]));
				});
			}

			bodyHost.appendChild(svcCard);
			bodyHost.appendChild(shareList);
		}

		function isAuthorizedPath(p) {
			return (rootsInfo.roots || []).some(function(r) {
				return r.exists && (p === r.path || p.indexOf(r.path + '/') === 0);
			});
		}

		function paintDisksTab() {
			bodyHost.innerHTML = '';

			var tmCard = E('section', { 'class': 'zf2-card zf2-tm-card' });
			var tmBody = E('div', { 'class': 'zf2-tm-body' }, '正在扫描目录空间占用…');
			tmCard.appendChild(tmBody);

			function renderTreemapPanel(duRes) {
				tmCard.innerHTML = '';
				var rootPills = E('div', { 'class': 'zf2-roots' }, (rootsInfo.roots || []).map(function(r) {
					var active = tmPath === r.path || tmPath.indexOf(r.path + '/') === 0;
					return E('button', {
						'type': 'button',
						'class': 'zf2-root-pill' + (active ? ' is-active' : '') + (!r.exists ? ' is-missing' : ''),
						'disabled': !r.exists ? 'disabled' : null,
						'click': function() { loadTreemap(r.path); }
					}, r.path);
				}));

				var activeRoot = (duRes && duRes.root) || tmPath;
				var parentDir = null;
				if (tmPath !== activeRoot && tmPath.indexOf('/') >= 0) {
					var pIdx = tmPath.lastIndexOf('/');
					var cand = pIdx > 0 ? tmPath.slice(0, pIdx) : '/';
					if (cand === activeRoot || cand.indexOf(activeRoot + '/') === 0)
						parentDir = cand;
				}

				var headActs = [];
				if (parentDir) {
					headActs.push(E('button', {
						'type': 'button',
						'class': 'btn',
						'click': function() { loadTreemap(parentDir); }
					}, '← 返回上级'));
				}
				headActs.push(E('button', {
					'type': 'button',
					'class': 'btn',
					'click': function() { tmCache = null; loadTreemap(tmPath); }
				}, '刷新'));
				headActs.push(E('button', {
					'type': 'button',
					'class': 'btn',
					'click': function() {
						curPath = tmPath;
						activeTab = 'files';
						tabBtns.forEach(function(b) { b.classList.toggle('is-active', b.getAttribute('data-t') === activeTab); });
						loadDir(tmPath);
					}
				}, '在文件浏览中打开'));

				var headEl = E('div', { 'class': 'zf2-tm-head' }, [
					E('div', { 'class': 'zf2-tm-title-grp' }, [
						E('h4', {}, '目录空间占用 Treemap'),
						E('code', {}, tmPath),
						duRes && duRes.ok ? E('span', { 'class': 'zf2-pill is-ok' }, '总计 ' + fmtSize(duRes.total_bytes)) : '',
						duRes && duRes.truncated ? E('span', { 'class': 'zf2-pill' }, '按前 4,000 项估算') : ''
					]),
					E('div', { 'class': 'zf2-acts' }, headActs)
				]);

				tmCard.appendChild(headEl);
				tmCard.appendChild(rootPills);

				if (!duRes || !duRes.ok) {
					tmCard.appendChild(E('div', { 'class': 'zf2-empty' }, '无法分析该目录空间：' + ((duRes && duRes.error) || '目录不存在或无权访问')));
					return;
				}

				var rects = computeTreemapLayout(duRes.items || [], 720, 260);
				if (!rects.length) {
					tmCard.appendChild(E('div', { 'class': 'zf2-empty' }, '当前目录暂无占用空间的文件'));
					return;
				}

				var stageWrap = E('div', { 'class': 'zf2-tm-stage' });
				stageWrap.innerHTML = renderTreemapSvg(rects, 720, 260);

				var defaultHud = '悬停或聚焦砖块查看空间详情 · 点击目录块下钻分析';
				var hudEl = E('div', { 'class': 'zf2-tm-hud', 'aria-live': 'polite' }, defaultHud);

				var tileEls = stageWrap.querySelectorAll('.zf2-tm-tile');
				for (var ti = 0; ti < tileEls.length; ti++) {
					tileEls[ti].addEventListener('mouseenter', function() {
						var r = rects[Number(this.getAttribute('data-tidx'))];
						if (!r) return;
						var it = r.item;
						hudEl.textContent = (it.name || '') + (it.is_mount ? ' [独立挂载盘]' : '') + ' · ' +
							(it.type === 'directory' ? ('目录 (' + (it.children_count || 0) + ' 项)') : '文件') + ' · ' +
							fmtSize(it.bytes) + ' (' + r.pct + '%)' + (it.drillable ? ' · 点击下钻' : '');
					});
					tileEls[ti].addEventListener('focus', function() {
						var r = rects[Number(this.getAttribute('data-tidx'))];
						if (!r) return;
						var it = r.item;
						hudEl.textContent = (it.name || '') + ' · ' + fmtSize(it.bytes) + ' (' + r.pct + '%)';
					});
					tileEls[ti].addEventListener('mouseleave', function() { hudEl.textContent = defaultHud; });
					tileEls[ti].addEventListener('blur', function() { hudEl.textContent = defaultHud; });
					tileEls[ti].addEventListener('click', function() {
						var r = rects[Number(this.getAttribute('data-tidx'))];
						if (r && r.item && r.item.drillable && r.item.path)
							loadTreemap(r.item.path);
					});
					tileEls[ti].addEventListener('keydown', function(ev) {
						if (ev.key === 'Enter' || ev.key === ' ') {
							var r = rects[Number(this.getAttribute('data-tidx'))];
							if (r && r.item && r.item.drillable && r.item.path) {
								ev.preventDefault();
								loadTreemap(r.item.path);
							}
						}
					});
				}

				var legendEl = E('div', { 'class': 'zf2-tm-legend' }, [
					E('span', { 'class': 'zf2-tm-leg' }, [ E('i', { 'class': 'zf2-tm-sw is-cat-dir' }), '目录' ]),
					E('span', { 'class': 'zf2-tm-leg' }, [ E('i', { 'class': 'zf2-tm-sw is-cat-archive' }), '镜像/压缩包' ]),
					E('span', { 'class': 'zf2-tm-leg' }, [ E('i', { 'class': 'zf2-tm-sw is-cat-media' }), '影音/图片' ]),
					E('span', { 'class': 'zf2-tm-leg' }, [ E('i', { 'class': 'zf2-tm-sw is-cat-text' }), '配置/文本' ]),
					E('span', { 'class': 'zf2-tm-leg' }, [ E('i', { 'class': 'zf2-tm-sw is-cat-other' }), '其他' ])
				]);

				tmCard.appendChild(stageWrap);
				tmCard.appendChild(hudEl);
				tmCard.appendChild(legendEl);
			}

			function loadTreemap(targetPath) {
				var reqId = ++tmReqId;
				tmPath = targetPath;
				callDu(targetPath).then(function(res) {
					if (reqId !== tmReqId) return;
					tmCache = res;
					renderTreemapPanel(res);
				}).catch(function() {
					if (reqId !== tmReqId) return;
					renderTreemapPanel({ ok: false, error: 'rpc_failed' });
				});
			}

			var grid = E('div', { 'class': 'zf2-disk-grid' });
			(disksInfo.disks || []).forEach(function(d) {
				var canDrill = isAuthorizedPath(d.mount);
				var smartPill = (d.smart && (d.smart.health || d.smart.temp_c != null))
					? E('span', { 'class': 'zf2-pill ' + (d.smart.health === 'PASSED' ? 'is-ok' : '') },
						'SMART ' + (d.smart.health || '') + (d.smart.temp_c != null ? (' · ' + d.smart.temp_c + '°C') : ''))
					: '';
				var ejectBtn = d.ejectable ? E('button', {
					'type': 'button',
					'class': 'btn',
					'click': function(ev) {
						ev.stopPropagation();
						callDiskEject(d.mount).then(function(r) {
							if (r && r.ok) {
								if (window.zwToast) window.zwToast('已安全弹出：' + d.mount, 'ok');
								callDisks().then(function(fresh) { disksInfo = fresh; paintDisksTab(); });
							} else if (window.zwToast) {
								window.zwToast('弹出失败：' + ((r && r.error === 'device_busy') ? '设备正被占用（请先关闭文件或暂停 ksmbd 共享）' : ((r && r.error) || '')), 'error');
							}
						});
					}
				}, '安全弹出') : '';
				var card = E('div', {
					'class': 'zf2-card' + (canDrill ? ' zf2-disk-clickable' : ''),
					'tabindex': canDrill ? '0' : null,
					'role': canDrill ? 'button' : null,
					'click': canDrill ? function() { loadTreemap(d.mount); } : null,
					'keydown': canDrill ? function(ev) {
						if (ev.key === 'Enter' || ev.key === ' ') {
							ev.preventDefault();
							loadTreemap(d.mount);
						}
					} : null
				}, [
					E('div', { 'class': 'zf2-card-head' }, [
						E('strong', {}, d.mount),
						E('div', { 'class': 'zf2-acts' }, [
							smartPill,
							E('span', { 'class': 'zf2-pill' }, d.used_pct + '% 已用' + (canDrill ? ' · 点击分析' : '')),
							ejectBtn
						])
					]),
					E('div', { 'class': 'zf2-muted' }, d.device + ' · 可用 ' + fmtSize(d.avail_kb * 1024) + ' / 共 ' + fmtSize(d.total_kb * 1024)),
					E('div', { 'class': 'zf2-dbar' }, [ E('i', { 'style': 'width:' + Math.min(100, d.used_pct) + '%' }) ])
				]);
				grid.appendChild(card);
			});

			bodyHost.appendChild(grid);

			var unmountedUsb = (disksInfo.block_devices || []).filter(function(b) { return b && b.mountable && !b.mounted && !b.is_system_disk; });
			if (unmountedUsb.length) {
				var usbCard = E('section', { 'class': 'zf2-card' }, [
					E('div', { 'class': 'zf2-card-head' }, [
						E('h4', {}, '检测到未挂载的外置 USB 存储分区'),
						E('span', { 'class': 'zf2-pill' }, unmountedUsb.length + ' 个可用')
					]),
					E('div', { 'class': 'zf2-list' }, unmountedUsb.map(function(b) {
						return E('div', { 'class': 'zf2-row' }, [
							E('div', { 'class': 'zf2-row-main' }, [
								E('strong', {}, b.device),
								b.label ? E('span', { 'class': 'zf2-pill' }, b.label) : '',
								E('span', { 'class': 'zf2-pill' }, (b.fstype || 'unknown').toUpperCase()),
								b.smart && b.smart.health ? E('span', { 'class': 'zf2-pill is-ok' }, 'SMART ' + b.smart.health + (b.smart.temp_c != null ? (' · ' + b.smart.temp_c + '°C') : '')) : ''
							]),
							E('div', { 'class': 'zf2-row-acts' }, [
								E('button', {
									'type': 'button',
									'class': 'btn cbi-button-apply',
									'click': function() {
										callDiskMount(b.device).then(function(r) {
											if (r && r.ok) {
												if (window.zwToast) window.zwToast('已挂载至 ' + r.mount, 'ok');
												callDisks().then(function(fresh) { disksInfo = fresh; paintDisksTab(); });
											} else if (window.zwToast) {
												window.zwToast('挂载失败：' + ((r && r.error) || ''), 'error');
											}
										});
									}
								}, '挂载到 /mnt')
							])
						]);
					}))
				]);
				bodyHost.appendChild(usbCard);
			}

			bodyHost.appendChild(tmCard);
			if (tmCache && tmCache.path === tmPath) renderTreemapPanel(tmCache);
			else loadTreemap(tmPath);
		}

		function paintTab() {
			if (activeTab === 'files') loadDir(curPath);
			else if (activeTab === 'share') paintShareTab();
			else paintDisksTab();
		}

		root.appendChild(E('header', { 'class': 'zf2-hero' }, [
			E('div', {}, [
				E('h2', {}, '文件管理与 ksmbd 局域网共享'),
				E('p', {}, '路径白名单沙箱保护 · 原始字节流大文件直传（绕过 100KB 上限）· 内核态 SMB3 高速共享。')
			]),
			E('div', { 'class': 'zf2-tabs' }, tabBtns)
		]));
		root.appendChild(bodyHost);
		paintTab();
		return root;
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
