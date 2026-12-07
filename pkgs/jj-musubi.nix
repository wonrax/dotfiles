# Live sync of jj repos (op log, commits, working-copy snapshots) across
# machines through a hub over ssh. https://github.com/bos/jj-musubi
#
# Packaged from upstream's release binaries rather than source: it needs rustc
# >= 1.97.1 (nixos-26.05 ships 1.95) and pumpkin's copy would otherwise compile
# jj-lib under QEMU on every bump. The Linux builds are static musl, so they
# run on NixOS as-is.
#
# Bump hub and daemons together: they come from this one package everywhere,
# and the protocol is pinned per release. Hashes are upstream's SHA256SUMS:
#   gh release download vX -R bos/jj-musubi -p SHA256SUMS
#   nix hash convert --hash-algo sha256 --to sri <hex>
# and the source hash (for the agent skill):
#   nix flake prefetch github:bos/jj-musubi/vX
#
# The agent skill ships in $out/share/jj-musubi/skills, fetched from the same
# tag rather than a flake input, so it can never drift from the binary it
# describes. home/common.nix links it into every agent's skills dir.
{
  lib,
  stdenvNoCC,
  fetchurl,
  fetchFromGitHub,
  makeWrapper,
  git,
  openssh,
}:

let
  version = "0.47.1";
  upstreamSrc = fetchFromGitHub {
    owner = "bos";
    repo = "jj-musubi";
    tag = "v${version}";
    hash = "sha256-hiQDJf6/08SDCNxs+vN7zC/EF+te/vf2Swi0HP7mfaY=";
  };
  targets = {
    x86_64-linux = {
      triple = "x86_64-unknown-linux-musl";
      hash = "sha256-eH3FHit/ucvaBPcPRMtNYSlZptx97vhATeZfwFuoGok=";
    };
    aarch64-linux = {
      triple = "aarch64-unknown-linux-musl";
      hash = "sha256-Y4/saNAGQrN1X3CmeLoGnvuEOA2USJE1lMWrh8EuTWY=";
    };
    aarch64-darwin = {
      triple = "aarch64-apple-darwin";
      hash = "sha256-VHFXgQaIuYJJfpvbP5mJaUrz0sspiVGWTNy29tY/9h4=";
    };
    x86_64-darwin = {
      triple = "x86_64-apple-darwin";
      hash = "sha256-w6sWYNumU13YjkIupiafOH0nzIlmuVtK5Dp6UMutVkc=";
    };
  };
  system = stdenvNoCC.hostPlatform.system;
  target = targets.${system} or (throw "jj-musubi: no upstream binary for ${system}");
in
stdenvNoCC.mkDerivation {
  pname = "jj-musubi";
  inherit version;

  src = fetchurl {
    url = "https://github.com/bos/jj-musubi/releases/download/v${version}/jj-musubi-${version}-${target.triple}.tar.gz";
    inherit (target) hash;
  };

  nativeBuildInputs = [ makeWrapper ];

  dontConfigure = true;
  dontBuild = true;
  # Stripping would break the darwin binary's code signature, and the static
  # Linux one has nothing for patchelf to do.
  dontFixup = true;

  installPhase = ''
    runHook preInstall
    install -Dm755 musubi $out/bin/musubi
    mkdir -p $out/share/jj-musubi/skills
    cp -r ${upstreamSrc}/skills/jj-musubi $out/share/jj-musubi/skills/
    # It shells out to `git` (the hub keeps each hive in a bare git repo) and
    # `ssh` by name, and systemd units get a bare PATH. Appended, so a
    # caller's own git/ssh still win.
    wrapProgram $out/bin/musubi --suffix PATH : ${
      lib.makeBinPath [
        git
        openssh
      ]
    }
    runHook postInstall
  '';

  meta = {
    description = "Live sync for jujutsu repositories across machines";
    homepage = "https://github.com/bos/jj-musubi";
    license = lib.licenses.asl20;
    mainProgram = "musubi";
    platforms = builtins.attrNames targets;
    sourceProvenance = with lib.sourceTypes; [ binaryNativeCode ];
  };
}
