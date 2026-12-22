# luci-app-zwrt-files

ZWRT 极轻 Web 文件管理与 `ksmbd` 内核态 SMB3 局域网共享中心（全架构 `PKGARCH:=all`，纯 `ucode + 原始字节流 CGI`）。

## 核心特性
- **路径白名单沙箱**：严格 `realpath` 校验，仅允许操作 `/etc/config/zwrt_files` 授权目录（默认 `/mnt`、`/opt`、`/tmp`、`/etc/openclash`、`/www/luci-static/zwrt/wallpapers`），杜绝 `..` 与符号链接越界。
- **原始字节流大文件直传**：`/www/cgi-bin/zwrt-files-io` 直接复用 LuCI `ubus session access` 鉴权并流式读写磁盘，彻底绕过 LuCI 表单 100KB 限制且零内存堆积。
- **三级细粒度 ACL**：拆分文件传输（`luci-app-zwrt-files`）、SMB 共享（`luci-app-zwrt-files-share`）、存储只读（`luci-app-zwrt-files-disk`）。
- **内核态 `ksmbd` 共享**：内置共享目录增删改、访客/只读开关、SMB 账户密码设置及 Windows / macOS 一键路径复制。
