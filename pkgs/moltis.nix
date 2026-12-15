# Local-first personal AI agent gateway in Rust.
# https://github.com/moltis-org/moltis
#
# Packaged from upstream's prebuilt release tarballs rather than source:
# upstream requires a nightly Rust toolchain (for portable SIMD) and compiling
# the full workspace for aarch64-linux under QEMU binfmt takes hours.
#
# To bump:
#   gh release download <TAG> -R moltis-org/moltis -p '*.sha256'
#   nix hash convert --hash-algo sha256 --to sri <hex>
{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  zlib,
}:

let
  version = "20261023.01";
  targets = {
    x86_64-linux = {
      triple = "x86_64-unknown-linux-gnu";
      hash = "sha256-kDjdhkbZ3bItq+U7nRsWQ5vT9MVNgXuKyuYwnJEQ3CQ=";
    };
    aarch64-linux = {
      triple = "aarch64-unknown-linux-gnu";
      hash = "sha256-jn3PYCxskftdtXNXtb4gexT9hlAO7/qU1yaUNHziuc4=";
    };
    aarch64-darwin = {
      triple = "aarch64-apple-darwin";
      hash = "sha256-E//zSc+59e9AaLpVGf3BngTJlY/mfoUx3UgXwMGZzFk=";
    };
  };
  system = stdenv.hostPlatform.system;
  target = targets.${system} or (throw "moltis: no upstream binary for ${system}");
in
stdenv.mkDerivation {
  pname = "moltis";
  inherit version;

  src = fetchurl {
    url = "https://github.com/moltis-org/moltis/releases/download/${version}/moltis-${version}-${target.triple}.tar.gz";
    inherit (target) hash;
  };

  sourceRoot = ".";

  nativeBuildInputs = lib.optionals stdenv.hostPlatform.isLinux [
    autoPatchelfHook
  ];

  buildInputs = lib.optionals stdenv.hostPlatform.isLinux [
    stdenv.cc.cc.lib
    zlib
  ];

  dontConfigure = true;
  dontBuild = true;
  dontStrip = stdenv.hostPlatform.isDarwin;

  installPhase = ''
    runHook preInstall
    install -Dm755 moltis $out/bin/moltis
    if [ -d share ]; then
      mkdir -p $out/share
      cp -r share/* $out/share/
    fi
    runHook postInstall
  '';

  meta = {
    description = "Personal AI agent gateway written in Rust";
    homepage = "https://github.com/moltis-org/moltis";
    license = lib.licenses.mit;
    mainProgram = "moltis";
    platforms = builtins.attrNames targets;
    sourceProvenance = with lib.sourceTypes; [ binaryNativeCode ];
  };
}
