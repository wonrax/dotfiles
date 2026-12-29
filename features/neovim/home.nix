{ config, pkgs, ... }:
{
  xdg.configFile.nvim = config.lib.dotfiles.link ".config/nvim";

  # libsqlite3 for smart-open (sqlite.lua through LuaJIT's FFI), which finds it in
  # .config/nvim/lua/plugins/smart-open.lua via vim.g.sqlite_clib_path.
  # Not pkgs.sqlite: neovim is pinned to an older nixpkgs, whose glibc can't load it.
  home.sessionVariables.LIBSQLITE = "${pkgs.neovim-sqlite.out}/lib/libsqlite3${pkgs.stdenv.hostPlatform.extensions.sharedLibrary}";
}
