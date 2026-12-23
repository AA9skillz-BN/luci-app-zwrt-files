# SPDX-License-Identifier: MIT
# luci-app-zwrt-files —— ZWRT 极轻 Web 文件管理与 ksmbd 局域网共享中心
#
# 全架构自包含包（PKGARCH:=all，纯 ucode + 原生字节流 CGI + ksmbd 内核 SMB3）：
# 路径沙箱白名单、绕过 100KB 表单上限的大文件流式上传下载、在线文本编辑与 ksmbd 共享管理。

include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-zwrt-files
PKG_VERSION:=1.1.0
PKG_RELEASE:=1

PKG_LICENSE:=MIT
PKG_LICENSE_FILES:=LICENSE
PKG_MAINTAINER:=AA9skillz-BN

include $(INCLUDE_DIR)/package.mk

define Package/$(PKG_NAME)
  SECTION:=luci
  CATEGORY:=LuCI
  SUBMENU:=3. Applications
  TITLE:=ZWRT 极轻 Web 文件管理与 ksmbd 共享中心
  DEPENDS:=+luci-base +rpcd-mod-ucode
  PKGARCH:=all
endef

define Package/$(PKG_NAME)/description
  ZWRT 全架构极轻 Web 文件管理与 ksmbd 共享中心：支持路径白名单沙箱、
  原始字节流大文件上传下载（无 100KB 限制）、文本在线编辑、三级细粒度 ACL 与 ksmbd 内核 SMB3 共享。
endef

define Build/Prepare
	mkdir -p $(PKG_BUILD_DIR)
endef

define Build/Compile
endef

define Package/$(PKG_NAME)/conffiles
/etc/config/zwrt_files
endef

define Package/$(PKG_NAME)/install
	$(INSTALL_DIR) $(1)/www/luci-static/resources/view/zwrt-files
	$(INSTALL_DATA) ./htdocs/luci-static/resources/view/zwrt-files/overview.js \
		$(1)/www/luci-static/resources/view/zwrt-files/overview.js
	$(INSTALL_DATA) ./htdocs/luci-static/resources/view/zwrt-files/overview.css \
		$(1)/www/luci-static/resources/view/zwrt-files/overview.css

	$(INSTALL_DIR) $(1)/www/cgi-bin
	$(INSTALL_BIN) ./root/www/cgi-bin/zwrt-files-io \
		$(1)/www/cgi-bin/zwrt-files-io

	$(INSTALL_DIR) $(1)/usr/share/luci/menu.d
	$(INSTALL_DATA) ./root/usr/share/luci/menu.d/luci-app-zwrt-files.json \
		$(1)/usr/share/luci/menu.d/luci-app-zwrt-files.json

	$(INSTALL_DIR) $(1)/usr/share/rpcd/acl.d
	$(INSTALL_DATA) ./root/usr/share/rpcd/acl.d/luci-app-zwrt-files.json \
		$(1)/usr/share/rpcd/acl.d/luci-app-zwrt-files.json

	$(INSTALL_DIR) $(1)/usr/share/rpcd/ucode
	$(INSTALL_DATA) ./root/usr/share/rpcd/ucode/zwrt-files.uc \
		$(1)/usr/share/rpcd/ucode/zwrt-files.uc

	$(INSTALL_DIR) $(1)/etc/config
	$(INSTALL_CONF) ./root/etc/config/zwrt_files \
		$(1)/etc/config/zwrt_files

	$(INSTALL_DIR) $(1)/lib/upgrade/keep.d
	$(INSTALL_DATA) ./root/lib/upgrade/keep.d/luci-app-zwrt-files \
		$(1)/lib/upgrade/keep.d/luci-app-zwrt-files
endef

define Package/$(PKG_NAME)/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] && exit 0
mkdir -p /mnt/share 2>/dev/null || true
rm -f /tmp/luci-indexcache* 2>/dev/null
rm -rf /tmp/luci-modulecache/* 2>/dev/null
/etc/init.d/rpcd reload >/dev/null 2>&1 || true
exit 0
endef

$(eval $(call BuildPackage,$(PKG_NAME)))
