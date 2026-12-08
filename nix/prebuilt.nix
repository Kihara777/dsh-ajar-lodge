# 两个原生包 —— **它们不是源码，是已经编译好的 .node**
#
# 而这不影响正确性，只要两件事做到：
#
#   ① 来源钉死（fetchurl + 哈希），不跑任何安装脚本
#   ② 把它们链到 NixOS 的 glibc 上（autoPatchelf）—— 否则 gnueabi 对不上
#
# 一处值得记下的选择：**不让 npm 去下载它们**。npm 的 postinstall 会在
# 构建期联网，而那样的构建不可复现。所以这里直接抓那个 tarball。
{ fetchurl, lib, stdenv, autoPatchelfHook }:

let
  # @currentspace/http3 的平台包：一个 .node，20 MB 左右
  http3Linux = fetchurl {
    url = "https://registry.npmjs.org/@currentspace/http3-linux-x64-gnu/-/http3-linux-x64-gnu-1.0.0.tgz";
    hash = "sha256-+2wDTgJCb/yMJ2zPeb94fCI5J4Mq1ieFcyUrtZmZ/9E=";
  };

  # @fails-components 的 quiche 后端：也是预编译的，napi v6
  quicheLinux = fetchurl {
    url = "https://github.com/fails-components/webtransport/releases/download/v1.6.12/webtransport-transport-http3-quiche-v1.6.12-napi-v6-linux-x64.tar.gz";
    hash = "sha256-9NO6OHK7g+ZjCaCRbyqhQxJuYDW/fesZJpT1wLVF4aI=";
  };
in
{
  inherit http3Linux quicheLinux;

  /** 解出来的两个目录，可以直接摆进 node_modules。 */
  http3Package = stdenv.mkDerivation {
    pname = "http3-linux-x64-gnu";
    version = "1.0.0";
    src = http3Linux;
    nativeBuildInputs = [ autoPatchelfHook ];
    buildInputs = [ stdenv.cc.cc.lib ];
    dontBuild = true;
    # **解包之后 Nix 会自己 cd 进唯一的顶层目录**，于是 `package/.` 就找不到了
    # （实测踩过：cannot stat 'package/.'）。钉住它，让 cwd 留在解包根。
    sourceRoot = ".";
    # tarball 里已经是 `package/…`
    installPhase = ''
      runHook preInstall
      mkdir -p $out
      cp -r package/. $out/
      runHook postInstall
    '';
  };

  quichePackage = stdenv.mkDerivation {
    pname = "webtransport-transport-http3-quiche-prebuild";
    version = "1.6.12";
    src = quicheLinux;
    nativeBuildInputs = [ autoPatchelfHook ];
    buildInputs = [ stdenv.cc.cc.lib ];
    dontBuild = true;
    sourceRoot = ".";
    installPhase = ''
      runHook preInstall
      # 那个 tarball 解出来就是 `build/Release/*.node` —— **整棵照搬**。
      # 先前我把它拷进 `$out/build/Release/`，于是变成
      # `build/Release/build/Release/`，而库只认前者（实测踩过两轮）。
      mkdir -p $out
      cp -r ./. $out/
      runHook postInstall
    '';
  };
}
