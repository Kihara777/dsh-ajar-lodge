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
          # `@fails-components/webtransport` 自己要的几个纯 JS 依赖。
          # **把它们的哈希也钉住** —— 否则构建期会去 npm 拿，那样不可复现。
          npmTarball = name: url: hash: pkgs.fetchurl { inherit url hash; name = "${name}.tgz"; };
          debugJs = npmTarball "debug" "https://registry.npmjs.org/debug/-/debug-4.3.4.tgz" "sha256-BJIsmy43poWN8rhwonjR06iqrX7Ew72EQn8NU8vyi88=";
          msJs = npmTarball "ms" "https://registry.npmjs.org/ms/-/ms-2.1.3.tgz" "sha256-9mFuFeUw7VUvnaotPOcZY5R8a8fJjJtk/T5nP9AmIsY=";
          bindingsJs = npmTarball "bindings" "https://registry.npmjs.org/bindings/-/bindings-1.5.0.tgz" "sha256-13eBF4xb2JqRsfbFVWrNURsbWSfrE+KtgYnKwp7rCQc=";
          fileUriJs = npmTarball "file-uri-to-path" "https://registry.npmjs.org/file-uri-to-path/-/file-uri-to-path-1.0.0.tgz" "sha256-VEDN9n51q5bzamvmPB1MPVQlWx0JcCc3EP7P6/qwb7M=";
          # **WebSocket 服务端**（ws 8.23.4，纯 JS，无强制依赖）—— 2026-12-30：
          # QUIC（UDP）在这条链路上只有 ~1KB/s，换成 TCP 的 WS。
          wsJs = npmTarball "ws" "https://registry.npmjs.org/ws/-/ws-8.23.4.tgz" "sha256-WZkPi0sxCaetPOAHlr9b/FmofiiX6dEEt5ngUXM5rHY=";
          # **quiche 那个包有两半**：JS 在 npm 上，`.node` 在 GitHub release 上。
          # 只装一半的话运行时报 "Cannot find package …/index.js"（实测踩过）。
          # **URL 要用作用域名** —— 短名会拿到一句 `{"error":"Not found"}`，
          # 而 21 字节的"tarball"照样能算出一个哈希（实测踩过）。
          quicheJs = npmTarball "quiche" "https://registry.npmjs.org/@fails-components/webtransport-transport-http3-quiche/-/webtransport-transport-http3-quiche-1.6.12.tgz" "sha256-h011lgxRXKeDpljVad48nGBqgWJG5Gjj0i59TiwgGEA=";
          h3Js = pkgs.fetchurl {
            url = "https://registry.npmjs.org/@currentspace/http3/-/http3-1.0.1.tgz";
            hash = "sha256-05NfDC1plkuJh+nVjBb3xUsWLBcUzS6gUD9IhkTUrIM=";
          };

          installer = pkgs.writeShellScript "ajar-install-nm" ''
            set -eu
            nm="$1"
            mkdir -p "$nm/@kihara777" "$nm/@fails-components" "$nm/@currentspace"
            cp -r ${seam}/src "$nm/@kihara777/dsh-ajar-seam"
            mkdir -p "$nm/@fails-components/webtransport"
            tar -xzf ${wtJs} -C "$nm/@fails-components/webtransport" --strip-components=1
            mkdir -p "$nm/@fails-components/webtransport-transport-http3-quiche"
            tar -xzf ${quicheJs} -C "$nm/@fails-components/webtransport-transport-http3-quiche" --strip-components=1
            # **整个取代替换，而不是往里拷** —— 往里拷会变成 build/build/Release，
            # 而库要的是 build/Release（实测踩过）。
            rm -rf "$nm/@fails-components/webtransport-transport-http3-quiche/build"
            cp -r ${prebuilt.quichePackage}/build "$nm/@fails-components/webtransport-transport-http3-quiche/build"
            mkdir -p "$nm/@currentspace/http3"
            tar -xzf ${h3Js} -C "$nm/@currentspace/http3" --strip-components=1
            cp -r ${prebuilt.http3Package} "$nm/@currentspace/http3-linux-x64-gnu"
            mkdir -p "$nm/debug" "$nm/ms" "$nm/bindings" "$nm/file-uri-to-path"
            tar -xzf ${debugJs} -C "$nm/debug" --strip-components=1
            tar -xzf ${msJs} -C "$nm/ms" --strip-components=1
            tar -xzf ${bindingsJs} -C "$nm/bindings" --strip-components=1
            tar -xzf ${fileUriJs} -C "$nm/file-uri-to-path" --strip-components=1
            mkdir -p "$nm/ws"
            tar -xzf ${wsJs} -C "$nm/ws" --strip-components=1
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
              # **每个组件内部 src 与 bin 都要是兄弟** —— 它们的入口都写
              # `../src/…`。分成 `hatch/` 与 `hatch-bin/` 之后运行时找不到模块，
              # 而这个错在 lodge 上已经踩过一次（实测两次，同一类）。
              mkdir -p $out/lib/ajar/hatch
              cp -r ${hatch}/src     $out/lib/ajar/hatch/src
              cp -r ${hatch}/bin     $out/lib/ajar/hatch/bin
              cp -r ${clicker}/src   $out/lib/ajar/clicker
              cp -r ${clicker}/public $out/lib/ajar/clicker-public
              # **src 与 bin 必须保持兄弟关系** —— lodge.mjs 里写的是
              # `../src/server.js`。一开始我把它们放成了 lodge/ 与 lodge-bin/，
              # 于是运行时找不到模块（实测踩过）。
              mkdir -p $out/lib/ajar/lodge
              cp -r ${./src}     $out/lib/ajar/lodge/src
              cp -r ${./bin}     $out/lib/ajar/lodge/bin
              cp -r ${./scripts} $out/lib/ajar/lodge/scripts

              bash ${installer} $out/lib/ajar/node_modules

              mkdir -p $out/bin
              makeWrapper ${pkgs.nodejs_24}/bin/node $out/bin/ajar-lodge \
                --add-flags "$out/lib/ajar/lodge/bin/lodge.mjs" \
                --set NODE_PATH "$out/lib/ajar/node_modules"

              # **主机那一边的三个入口。** 它们与 lodge 共用同一棵 node_modules，
              # 所以 NODE_PATH 指的也是那一份 —— 协议只有一份，不该有两个副本。
              #
              # 而 hatch 的 bin 与 src 同样是兄弟关系（`../src/…`），保持原样。
              makeWrapper ${pkgs.nodejs_24}/bin/node $out/bin/ajar-hatch-pair \
                --add-flags "$out/lib/ajar/hatch/bin/pair.mjs" \
                --set NODE_PATH "$out/lib/ajar/node_modules"
              makeWrapper ${pkgs.nodejs_24}/bin/node $out/bin/ajar-hatch \
                --add-flags "$out/lib/ajar/hatch/bin/hatch.mjs" \
                --set NODE_PATH "$out/lib/ajar/node_modules"

              # clicker 的那份页面与 worker —— 运维要能把它们指给 lodge。
              # **不复制进两处**：一个路径，一个来源。
              ln -s $out/lib/ajar/clicker-public $out/share-clicker 2>/dev/null || true
              runHook postInstall
            '';
          };

          /**
           * **给 k3s 的那个镜像。**
           *
           * 它只是把同一个包（`ajar`）套进一个容器里 —— 没有第二份构建，
           * 所以镜像里的 lodge 和本机跑的是**同一棵** store 树。
           *
           * 两个端口是 **UDP**（WebTransport 与主机端点），一个 TCP（页面）：
           * k8s 的 Service 要按这个分开写，而 nginx 只管 TCP 那一个。
           *
           * 证书不烤进镜像 —— 挂载进来（`AJAR_CERT` / `AJAR_KEY`）。
           * 把它烤进去，就等于在镜像里放了一把钥匙。
           */
          dockerImage = pkgs.dockerTools.buildImage {
            name = "ajar-lodge";
            tag = "latest";
            copyToRoot = pkgs.buildEnv {
              name = "ajar-root";
              paths = [ ajar pkgs.cacert pkgs.glibc ];
              pathsToLink = [ "/bin" "/lib" "/lib64" "/share-clicker" ];
            };
            # QUIC 的 qs_new 会找 /etc/ssl/cert.pem（见 ajar 的 strace）；
            # cacert 里的路径是 ca-bundle.crt，补一个符号链接让它能读到。
            extraCommands = ''
              mkdir -p etc/ssl
              ln -sf ${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt etc/ssl/cert.pem
            '';
            config = {
              Cmd = [ "/bin/ajar-lodge" ];
              Env = [
                "AJAR_HOST=0.0.0.0"
                "AJAR_HTTP_PORT=8543"
                "AJAR_WT_PORT=8544"
                "AJAR_HOST_PORT=8545"
              ];
              ExposedPorts = {
                "8543/tcp" = {};
                "8544/udp" = {};
                "8545/udp" = {};
              };
            };
          };
        in
        { default = ajar; inherit ajar; inherit dockerImage; });
    };
}
