#!/bin/sh
# 自签证书 —— **WebTransport 的 serverCertificateHashes 要求**：
#   · ECDSA
#   · 有效期 ≤ 14 天
# 生成到 /tmp/h3-test（默认路径），或由 CERT/KEY 环境变量指定。
set -e
out="${1:-/tmp/h3-test}"
mkdir -p "$out"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
  -keyout "$out/key.pem" -out "$out/cert.pem" -days 2 -nodes \
  -subj "/CN=ajar-probe" \
  -addext "subjectAltName=DNS:harukax.lan,DNS:localhost,IP:127.0.0.1,IP:192.168.1.100"
echo "证书写到 $out"
