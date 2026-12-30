include $(TOPDIR)/rules.mk

PKG_NAME:=livesrc
PKG_VERSION:=1.0.0
PKG_RELEASE:=1
PKG_MAINTAINER:=PCXX AI Expert
PKG_LICENSE:=MIT

include $(INCLUDE_DIR)/package.mk

define Package/livesrc
  SECTION:=net
  CATEGORY:=Network
  SUBMENU:=Video
  TITLE:=Live source aggregator with EPG, grouping and subscription
  DEPENDS:=+nodejs
endef

define Package/livesrc/description
  Live source aggregator (Node.js backend + SQLite + static web UI).
  REQUIRES Node.js >= 22.5 (--experimental-sqlite / node:sqlite).
  OpenWrt 24.10 official feed ships Node 20: add a Node 22 feed
  (e.g. github.com/nxhack/openwrt-node-packages) before installing.
endef

define Build/Compile
	true
endef

define Package/livesrc/install
	$(INSTALL_DIR) $(1)/opt/livesrc $(1)/opt/livesrc/bin
	$(CP) $(CURDIR)/package.json $(1)/opt/livesrc/
	$(CP) $(CURDIR)/server $(1)/opt/livesrc/
	$(CP) $(CURDIR)/public $(1)/opt/livesrc/
	$(INSTALL_BIN) $(CURDIR)/deploy/openwrt/files/opt/livesrc/bin/livesrc $(1)/opt/livesrc/bin/livesrc
	$(INSTALL_DIR) $(1)/etc/init.d $(1)/etc/config
	$(INSTALL_BIN) $(CURDIR)/deploy/openwrt/files/etc/init.d/livesrc $(1)/etc/init.d/livesrc
	$(INSTALL_CONF) $(CURDIR)/deploy/openwrt/files/etc/config/livesrc $(1)/etc/config/livesrc
endef

$(eval $(call BuildPackage,livesrc))
