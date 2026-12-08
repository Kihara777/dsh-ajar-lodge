# ajar —— 四个仓库，一个东西
#
# 它们是分开的仓库，因为分开之后每一份都能单独读：
#
#   seam     协议：握手、帧、消息、身份、绑定
#   lodge    中继：只让路，不判断
#   hatch    主机：它验，它决定放不放
#   clicker  客户端：浏览器里那把钥匙
#
# 而它们合起来才是一件东西，所以这里一起打包。
{
  description = "ajar —— 一扇虚掩的门";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    # **三个仓库没有 flake.nix** —— 它们只是源码。
    # `flake = false` 就是"别把当 flake 求值，直接把树给我"。
    seam = { url = "github:Kihara777/dsh-ajar-seam"; flake = false; };
    hatch = { url = "github:Kihara777/dsh-ajar-hatch"; flake = false; };
    clicker = { url = "github:Kihara777/dsh-ajar-clicker"; flake = false; };
  };

  outputs = { self, nixpkgs, seam, hatch, clicker }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f (import nixpkgs { inherit system; }));
    in
    {
      packages = forAll (pkgs:
        let
          prebuilt = import ./nix/prebuilt.nix {
            inherit (pkgs) fetchurl lib stdenv autoPatchelfHook;
          };

          # @fails-components/webtransport 的 JS 那一半
          wtJs = pkgs.fetchurl {
            url = "https://registry.npmjs.org/@fails-components/webtransport/-/webtransport-1.6.12.tgz";
            hash = "sha256-XEtzREvRdlIVF7DXqpOTzrw8HHDl0AtIkSWSzVdXVqQ=";
          };
          h3Js = pkgs.fetchurl {
            url = "https://registry.npmjs.org/@currentspace/http3/-/http3-1.0.0.tgz";
            hash = "sha256-ZV0kHYB6aE1cV5sYV0Q+2a5aB2nulw+rlY+uxvRHztE=";
          };

          installer = pkgs.writeShellScript "ajar-install-nm" ''
            set -eu
            nm="$1"
            mkdir -p "$nm/@kihara777" "$nm/@fails-components" "$nm/@currentspace"
            cp -r ${seam}/src "$nm/@kihara777/dsh-ajar-seam"
            mkdir -p "$nm/@fails-components/webtransport"
            tar -xzf ${wtJs} -C "$nm/@fails-components/webtransport" --strip-components=1
            cp -r ${prebuilt.quichePackage} "$nm/@fails-components/webtransport-transport-http3-quiche"
            mkdir -p "$nm/@currentspace/http3"
            tar -xzf ${h3Js} -C "$nm/@currentspace/http3" --strip-components=1
            cp -r ${prebuilt.http3Package} "$nm/@currentspace/http3-linux-x64-gnu"
          '';

          ajar = pkgs.stdenv.mkDerivation {
            pname = "ajar";
            version = "0.1.0";
            dontUnpack = true;
            nativeBuildInputs = [ pkgs.makeWrapper pkgs.autoPatchelfHook ];
            buildInputs = [ pkgs.nodejs_24 pkgs.stdenv.cc.cc.lib pkgs.zlib ];

            installPhase = ''
              runHook preInstall
              mkdir -p $out/lib/ajar
              cp -r ${seam}/src      $out/lib/ajar/seam
              cp -r ${hatch}/src     $out/lib/ajar/hatch
              cp -r ${hatch}/bin     $out/lib/ajar/hatch-bin
              cp -r ${clicker}/src   $out/lib/ajar/clicker
              cp -r ${clicker}/public $out/lib/ajar/clicker-public
              cp -r ${./src}         $out/lib/ajar/lodge
              cp -r ${./bin}         $out/lib/ajar/lodge-bin
              cp -r ${./scripts}     $out/lib/ajar/lodge-scripts 2>/dev/null || true

              bash ${installer} $out/lib/ajar/node_modules

              mkdir -p $out/bin
              makeWrapper ${pkgs.nodejs_24}/bin/node $out/bin/ajar-lodge \
                --add-flags "$out/lib/ajar/lodge-bin/lodge.mjs" \
                --set NODE_PATH "$out/lib/ajar/node_modules"
              runHook postInstall
            '';
          };
        in
        { default = ajar; inherit ajar; });
    };
}
