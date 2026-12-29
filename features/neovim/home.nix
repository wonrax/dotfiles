{ config, pkgs, ... }:
{
  xdg.configFile.nvim = config.lib.dotfiles.link ".config/nvim";

  home.packages = with pkgs; [
    # Language servers, enabled in .config/nvim/lua/plugins/lsp-config.lua
    ltex-ls-plus
    lua-language-server
    nil
    typescript-language-server
    vscode-langservers-extracted # jsonls

    # nvim-treesitter compiles its parsers with this and a C compiler
    tree-sitter
  ];

  # libsqlite3 for smart-open (sqlite.lua through LuaJIT's FFI), which finds it in
  # .config/nvim/lua/plugins/smart-open.lua via vim.g.sqlite_clib_path.
  home.sessionVariables.LIBSQLITE = "${pkgs.sqlite.out}/lib/libsqlite3${pkgs.stdenv.hostPlatform.extensions.sharedLibrary}";
}
