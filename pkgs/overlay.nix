{ inputs }:
final: _prev:
let
  inherit (final.stdenv.hostPlatform) system;
in
{
  diffui = inputs.diffui.packages.${system}.default;
  jj-musubi = final.callPackage ./jj-musubi.nix { };
  neovim = inputs.nixpkgs-neovim.legacyPackages.${system}.neovim;
  # Neovim loads this into its own process, so it has to be built against the same glibc
  neovim-sqlite = inputs.nixpkgs-neovim.legacyPackages.${system}.sqlite;
}
