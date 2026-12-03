{ lib, buildGoModule }:

buildGoModule {
  pname = "article-extractor";
  version = "0.1.0";

  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./go.mod
      ./go.sum
      (lib.fileset.fileFilter (f: f.hasExt "go") ./.)
    ];
  };

  vendorHash = "sha256-3Hg4hxbtUufmwQ76vMF9yVZe8qCd1q1BwtHt+yV3h88=";

  env.CGO_ENABLED = 0;
  ldflags = [ "-s" "-w" ];

  meta = {
    description = "Turns article URLs into clean reader HTML (Firecrawl + go-readability)";
    mainProgram = "article-extractor";
    license = lib.licenses.mit;
  };
}
