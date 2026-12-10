# 两个原生包 —— **它们不是源码，是已经编译好的 .node**
#
# 而这不影响正确性，只要两件事做到：
#
#   ① 来源钉死（fetchurl + 哈希），不跑任何安装脚本
#   ② 把它们链到 NixOS 的 glibc 上（autoPatchelf）—— 否则 gnueabi 对不上
#
# 一处值得记下的选择：**不让 npm 去下载它们**。npm 的 postinstall 会在
# 构建期联网，而那样的构建不可复现。所以这里直接抓那个 tarball。
#
# ## 两个平台（2026-12-08 补的 aarch64）
#
# 上游两套产物按平台给不同文件名，而**哈希也不同** —— 四个数字钉在下面这张表里。
# 表里没有的平台**直接抛一句能读的话**：让 fetchurl 去撞一个 404 的话，报出来是
# 「unable to download」，看不出是「这个平台没有产物」。
{ fetchurl, lib, stdenv, autoPatchelfHook }:

let
  prod = {
    "x86_64-linux" = {
      http3Name = "x64";
      http3Hash = "sha256-DwmDvE1rAdnlMhOgskPNVjZE43s2reWqeltt1XdGNdA=";
      quicheName = "x64";
      quicheHash = "sha256-9NO6OHK7g+ZjCaCRbyqhQxJuYDW/fesZJpT1wLVF4aI=";
    };
    "aarch64-linux" = {
      http3Name = "arm64";
      http3Hash = "sha256-oAaKNG9MCkwHkLGB2mzHXXcZKBlsoILv1QZmcKBKUnM=";
      quicheName = "arm64";
      quicheHash = "sha256-2zRMFc1MD46YJVgNg+ZfInCMMuq9p6AnhsawUSSJryg=";
    };
  };

  p = prod.${stdenv.hostPlatform.system} or (throw
    "ajar: 这个平台没有预编译的原生包 —— 现在只有 ${lib.concatStringsSep " / " (lib.attrNames prod)}，"
    + "而这里是 ${stdenv.hostPlatform.system}。上游只发 linux 的 x64 与 arm64。");

  # @currentspace/http3 的平台包：一个 .node，20 MB 左右
  http3Linux = fetchurl {
    url = "https://registry.npmjs.org/@currentspace/http3-linux-${p.http3Name}-gnu/-/http3-linux-${p.http3Name}-gnu-1.0.1.tgz";
    hash = p.http3Hash;
  };

  # @fails-components 的 quiche 后端：也是预编译的，napi v6
  quicheLinux = fetchurl {
    url = "https://github.com/fails-components/webtransport/releases/download/v1.6.12/webtransport-transport-http3-quiche-v1.6.12-napi-v6-linux-${p.quicheName}.tar.gz";
    hash = p.quicheHash;
  };
in
{
  inherit http3Linux quicheLinux;

  /** 解出来的两个目录，可以直接摆进 node_modules。 */
  http3Package = stdenv.mkDerivation {
    pname = "http3-linux-${p.http3Name}-gnu";
    version = "1.0.1";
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
