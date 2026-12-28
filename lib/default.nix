{ inputs }:
let
  inherit (inputs.nixpkgs) lib;

  defaultUser = {
    username = "wonrax";
    fullname = "Hai L. Ha-Huy";
    email = "hahuylonghai2012@gmail.com";
    # 1password general SSH key
    ssh-pub-key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILcVnyW/bNR+hbNQ4utoprtSm8ONNFMER9lgLT9u9rVu";
  };
in
{
  # Builds a NixOS or nix-darwin system, going by `system`. Every module gets these arguments:
  #   inputs        the flake's inputs
  #   user          whose machine it is, see defaultUser
  #   unstablePkgs  nixpkgs-unstable, for what has to be newer than the release
  mkHost =
    {
      system,
      modules,
      user ? { },
    }:
    let
      isDarwin = lib.hasSuffix "-darwin" system;
      build = if isDarwin then inputs.darwin.lib.darwinSystem else lib.nixosSystem;
    in
    build {
      inherit system;
      specialArgs = {
        inherit inputs;
        user = defaultUser // user;
        # Not legacyPackages: that has the default config, so unfree packages fail to evaluate.
        unstablePkgs = import inputs.nixpkgs-unstable {
          inherit system;
          config.allowUnfree = true;
        };
      };
      modules = [
        {
          nixpkgs.overlays = [ (import ../pkgs/overlay.nix { inherit inputs; }) ];
          nixpkgs.config.allowUnfree = true;
        }
        (
          if isDarwin then
            inputs.home-manager.darwinModules.home-manager
          else
            inputs.home-manager.nixosModules.home-manager
        )
        ../features/home-manager
      ]
      ++ modules;
    };
}
