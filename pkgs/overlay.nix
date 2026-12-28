{ inputs }:
final: _prev:
let
  inherit (final.stdenv.hostPlatform) system;
in
{
  diffui = inputs.diffui.packages.${system}.default;
  jj-musubi = final.callPackage ./jj-musubi.nix { };
  neovim = inputs.nixpkgs-neovim.legacyPackages.${system}.neovim;
}
