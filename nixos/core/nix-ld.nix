{ pkgs, ... }:
{
  # nix-ld finds these through NIX_LD_LIBRARY_PATH. Don't add them to LD_LIBRARY_PATH: programs built
  # by Nix read that too, and an empty entry in it means the current directory.
  programs.nix-ld = {
    enable = true;
    libraries = [ pkgs.libxkbcommon ];
  };
}
