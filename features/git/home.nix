{
  lib,
  pkgs,
  user,
  ...
}:
{
  programs.git = {
    enable = true;
    lfs.enable = true;
    settings = {
      user.name = user.username;
      user.email = user.email;
      user.signingKey = user.ssh-pub-key;

      pull.rebase = false;
      pull.ff = true;

      commit.gpgsign = true;
      gpg.format = "ssh";

      merge.conflictStyle = "diff3";

      # `git dft` shows structural diffs with difftastic. Plain `git diff` and `git log` go through delta.
      alias.dft = "difftool";
      diff = {
        colorMoved = "default";
        tool = "difftastic";
      };
      difftool = {
        prompt = false;
        difftastic.cmd = ''${lib.getExe pkgs.difftastic} "$LOCAL" "$REMOTE"'';
      };
      pager.difftool = true;

      core.pager = "${pkgs.delta}/bin/delta";
      interactive.diffFilter = "${pkgs.delta}/bin/delta --color-only --detect-dark-light always";
      delta = {
        navigate = true;
        line-numbers = true;
      };
    };
  };
}
