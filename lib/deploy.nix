# deploy-rs nodes and the `nix run .#deploy-<host>` apps.
{ inputs }:
let
  inherit (inputs.nixpkgs) lib;

  # deploy-rs from the binary cache instead of the flake's own, which would be built from source
  activateFor =
    system:
    let
      pkgs = import inputs.nixpkgs {
        inherit system;
        overlays = [
          inputs.deploy-rs.overlays.default
          (_: prev: {
            deploy-rs = {
              inherit (inputs.nixpkgs.legacyPackages.${system}) deploy-rs;
              inherit (prev.deploy-rs) lib;
            };
          })
        ];
      };
    in
    pkgs.deploy-rs.lib.activate.nixos;

  nodeName = from: host: "from-${from}-to-${host}";
in
{
  # One node per machine that deploys, since where the build runs depends on that: Linux builds for
  # both architectures (aarch64 through binfmt), macOS leaves it to the target.
  mkNodes =
    { from, hosts }:
    lib.listToAttrs (
      lib.mapCartesianProduct
        (
          { from, host }:
          lib.nameValuePair (nodeName from host) (
            {
              hostname = host;
              profiles.system = {
                user = "root";
                path = activateFor hosts.${host}.nixos.pkgs.stdenv.hostPlatform.system hosts.${host}.nixos;
              };
              remoteBuild = !lib.hasSuffix "-linux" from;
            }
            // removeAttrs hosts.${host} [ "nixos" ]
          )
        )
        {
          inherit from;
          host = lib.attrNames hosts;
        }
    );

  mkApp = pkgs: host: {
    type = "app";
    program = lib.getExe (
      pkgs.writeShellScriptBin "deploy-${host}" ''
        ${lib.getExe pkgs.deploy-rs} .#${nodeName pkgs.stdenv.hostPlatform.system host} \
          --auto-rollback false --magic-rollback false --skip-checks
      ''
    );
  };
}
