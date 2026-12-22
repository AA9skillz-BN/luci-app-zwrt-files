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
var callReadText = rpc.declare({ object: 'luci.zwrt_files', method: 'read_text', params: [ 'path' ], expect: {} });
var callWriteText = rpc.declare({ object: 'luci.zwrt_files', method: 'write_text', params: [ 'path', 'content' ], expect: {} });
var callMkdir = rpc.declare({ object: 'luci.zwrt_files', method: 'mkdir', params: [ 'path', 'name' ], expect: {} });
var callRename = rpc.declare({ object: 'luci.zwrt_files', method: 'rename', params: [ 'path', 'new_name' ], expect: {} });
var callRemove = rpc.declare({ object: 'luci.zwrt_files', method: 'remove', params: [ 'path' ], expect: {} });
var callDisks = rpc.declare({ object: 'luci.zwrt_files', method: 'disks', expect: {} });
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

return view.extend({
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
			link.href = L.resource('view/zwrt-files/overview.css') + '?v=1.0.0';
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
				paintFilesTab();
			});
		}

		function uploadRawFile(file, progEl) {
			var targetPath = (curPath === '/' ? '' : curPath) + '/' + file.name;
			var xhr = new XMLHttpRequest();
			xhr.open('POST', streamUrl(targetPath, false), true);
			if (L && L.env && L.env.sessionid)
				xhr.setRequestHeader('X-ZWRT-Session', L.env.sessionid);
			xhr.setRequestHeader('Content-Type', 'application/octet-stream');
			xhr.upload.onprogress = function(ev) {
				if (ev.lengthComputable && progEl) {
					var pct = Math.round((ev.loaded / ev.total) * 100);
					progEl.hidden = false;
					progEl.textContent = '正在流式上传 ' + file.name + ' … ' + pct + '% (' + fmtSize(ev.loaded) + ' / ' + fmtSize(ev.total) + ')';
				}
			};
			xhr.onload = function() {
				if (progEl) progEl.hidden = true;
				var resp = {};
				try { resp = JSON.parse(xhr.responseText || '{}'); } catch (e) {}
				if (xhr.status === 200 && resp.ok) {
					if (window.zwToast) window.zwToast('上传成功：' + file.name + ' (' + fmtSize(resp.bytes) + ')', 'ok');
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
					if (window.zwToast) window.zwToast('无法打开文本：' + ((res && res.error) || '文件过大或不可读'), 'warn');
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

			var tbl = E('div', { 'class': 'zf2-list' });
			if (!curEntries.length) {
				tbl.appendChild(E('div', { 'class': 'zf2-empty' }, '空目录 — 可点击右上角“流式上传文件”或直接拖拽文件到此区域'));
			} else {
				curEntries.forEach(function(item) {
					var isDir = item.type === 'directory';
					var rowActs = [];
					if (isDir) {
						rowActs.push(E('button', { 'type': 'button', 'class': 'btn', 'click': function() { loadDir(item.path); } }, '打开'));
					} else {
						if (item.size <= (rootsInfo.max_edit_bytes || 262144))
							rowActs.push(E('button', { 'type': 'button', 'class': 'btn', 'click': function() { openEditor(item.path); } }, '编辑'));
						rowActs.push(E('a', { 'class': 'btn', 'href': streamUrl(item.path, true), 'download': item.name }, '下载'));
					}
					rowActs.push(E('button', {
						'type': 'button',
						'class': 'btn',
						'click': function() {
							var rInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': item.name });
							ui.showModal('重命名', [
								rInp,
								E('div', { 'class': 'right', 'style': 'margin-top:12px' }, [
									E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, '取消'),
									' ',
									E('button', {
										'type': 'button',
										'class': 'btn cbi-button-apply',
										'click': function() {
											var nv = (rInp.value || '').trim();
											if (!nv || nv === item.name) { ui.hideModal(); return; }
											callRename(item.path, nv).then(function(r) {
												ui.hideModal();
												if (r && r.ok) loadDir(curPath);
												else if (window.zwToast) window.zwToast('重命名失败：' + ((r && r.error) || ''), 'error');
											});
										}
									}, '确定')
								])
							]);
						}
					}, '改名'));
					rowActs.push(E('button', {
						'type': 'button',
						'class': 'btn cbi-button-negative',
						'click': function() {
							callRemove(item.path).then(function(r) {
								if (r && r.ok) {
									if (window.zwToast) window.zwToast('已删除：' + item.name, 'ok');
									loadDir(curPath);
								} else if (window.zwToast) {
									window.zwToast('删除失败：' + ((r && r.error) || '目录非空'), 'error');
								}
							});
						}
					}, '删除'));

					tbl.appendChild(E('div', { 'class': 'zf2-row' }, [
						E('div', { 'class': 'zf2-row-main' }, [
							E('span', { 'class': 'zf2-ico ' + (isDir ? 'is-dir' : 'is-file') }, isDir ? 'DIR' : 'FILE'),
							isDir
								? E('button', { 'type': 'button', 'class': 'zf2-link', 'click': function() { loadDir(item.path); } }, item.name)
								: E('span', { 'class': 'zf2-fname' }, item.name)
						]),
						E('div', { 'class': 'zf2-row-meta' }, [
							E('span', {}, isDir ? '目录' : fmtSize(item.size)),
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

		function paintDisksTab() {
			bodyHost.innerHTML = '';
			var grid = E('div', { 'class': 'zf2-disk-grid' });
			(disksInfo.disks || []).forEach(function(d) {
				grid.appendChild(E('div', { 'class': 'zf2-card' }, [
					E('div', { 'class': 'zf2-card-head' }, [
						E('strong', {}, d.mount),
						E('span', { 'class': 'zf2-pill' }, d.used_pct + '% 已用')
					]),
					E('div', { 'class': 'zf2-muted' }, d.device + ' · 可用 ' + fmtSize(d.avail_kb * 1024) + ' / 共 ' + fmtSize(d.total_kb * 1024)),
					E('div', { 'class': 'zf2-dbar' }, [ E('i', { 'style': 'width:' + Math.min(100, d.used_pct) + '%' }) ])
				]));
			});
			bodyHost.appendChild(grid);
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
