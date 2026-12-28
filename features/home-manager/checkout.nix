# Links files into the checkout of this repository instead of copying them to the store, so that edits
# apply without a switch: `xdg.configFile.nvim = config.lib.dotfiles.link ".config/nvim";`
{ config, lib, ... }:
let
  checkout = "${config.home.homeDirectory}/.dotfiles";
in
{
  lib.dotfiles.link = path: {
    source = config.lib.file.mkOutOfStoreSymlink "${checkout}/${path}";
    recursive = true;
    executable = false;
  };

  home.activation.assertDotfilesLocation =
    lib.hm.dag.entryBefore
      [
        "installPackages"
        "linkGeneration"
      ]
      ''
        if [ ! -f "${checkout}/flake.nix" ]; then
          echo "Please clone the dotfiles repository to ~/.dotfiles"
          exit 1
        fi
      '';
}
