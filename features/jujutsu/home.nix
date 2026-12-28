{ pkgs, user, ... }:
{
  programs.jujutsu = {
    enable = true;
    settings = {
      signing = {
        # sign at push time only (revsets.git-sign-on-push): "own" runs the signer on
        # every rewrite, and through 1Password each call takes seconds
        behavior = "drop";
        backend = "ssh";
        key = user.ssh-pub-key;
      };
      # lazily signing only on push
      revsets.git-sign-on-push = "~signed() & mine()";
      user = {
        name = user.username;
        email = user.email;
      };
      aliases = {
        difft = [
          "diff"
          "--tool"
          "difft"
        ];
        # take the closest ancestor bookmark and move them the current change
        # https://github.com/jj-vcs/jj/discussions/2425#discussioncomment-11425112
        tug = [
          "bookmark"
          "move"
          "--from"
          "heads(::@- & bookmarks())"
          "--to"
          "@-"
        ];
        # tug and push only the moved bookmark with confirmation
        tp = [
          "util"
          "exec"
          "--"
          "bash"
          "-c"
          ''
            jj tug
            bookmark=$(jj bookmark list -r @- --template 'name ++ "\n"' | head -n 1)
            if [ -z "$bookmark" ]; then
              echo "No bookmark found at @-"
              exit 1
            fi
            jj git push -b "$bookmark" --dry-run
            read -p "Confirm push bookmark '$bookmark'? [y/N] " -n 1 -r
            echo
            if [[ $REPLY =~ ^[Yy]$ ]]; then
              jj git push -b "$bookmark"
            fi
          ''
        ];
      };
      merge-tools = {
        difft = {
          program = "${pkgs.difftastic}/bin/difft";
          diff-args = [
            "--color=always"
            "--display"
            "inline"
            "$left"
            "$right"
          ];
        };
      };
      # Only affects repos joined to a musubi hive: the daemon snapshots edits
      # ~5s after a save, so work syncs even if I never ran a jj command before
      # walking away. Everything snapshotted replicates, so keep secrets
      # ignored in those repos.
      musubi.auto-snapshot = true;
      ui = {
        default-command = [ "log" ];
        show-cryptographic-signatures = true;
        diff-formatter = ":git"; # so that delta can parse it
        pager = [
          "${pkgs.delta}/bin/delta"
          "--true-color"
          "always"
          "--hunk-header-decoration-style"
          "blue"
          "--width=-2" # use terminal width minus 2
          "--file-style=bold"
          "--file-decoration-style"
          "omit"
          "--line-numbers-right-format"
          "{np} "
          "--line-numbers-left-format"
          "{nm} "
        ];
      };
      colors."diff token" = {
        underline = false;
      };
    };
  };

}
