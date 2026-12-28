{
  pkgs,
  config,
  user,
  ...
}:
{
  programs.nushell = {
    enable = true;
    environmentVariables = config.home.sessionVariables // {
      # fix for zellij not detecting session while inside nix devshell
      # https://github.com/zellij-org/zellij/issues/3637#issuecomment-2983923630
      # https://github.com/zellij-org/zellij/issues/3708#issuecomment-3028995196
      ZELLIJ_SOCKET_DIR = "/tmp";
    };
    configFile.text = ''
      # Convert PATH to a list if it's a string
      if ($env.PATH | describe) == "string" {
        $env.PATH = ($env.PATH | split row (char esep))
      }

      # Manual PATH prepend (not home.sessionPath) so that user-installed
      # binaries from npm/cargo/etc take precedence over nix-installed ones.
      # The guard prevents recursive subshells from re-prepending.
      # /run/current-system/sw/bin is appended, never prepended: it holds a
      # non-setuid sudo that must not shadow /run/wrappers/bin/sudo (sudo
      # hard-fails when it wins, which breaks nh/nixos-rebuild).
      if not ("DOTFILES_PATH_INITIALIZED" in $env) {
        $env.PATH = (([
          "~/.dotfiles/bin",
          "~/.cargo/bin",
          "~/.npm-packages/bin",
          "~/.orbstack/bin",
          "/usr/local/bin",
          "~/go/bin",
          "~/.local/bin",
          "/etc/profiles/per-user/${user.username}/bin",
          "/nix/var/nix/profiles/default/bin"
        ] | each { |p| path expand --no-symlink }) ++ $env.PATH ++ [
          "/run/wrappers/bin",
          "/run/current-system/sw/bin"
        ] | uniq)

        $env.DOTFILES_PATH_INITIALIZED = true
      }

      $env.npm_config_prefix = "~/.npm-packages"

      # Aliases
      alias cat = bat
      alias la = ls -la
      alias l = ls
      alias cdd = cd ..
      alias gdfz = git-diff-fzf

      def gstfz [] {
        git status --short | awk '{print $2}' | fzf -m
      }

      $env.SHELL = "${pkgs.nushell}/bin/nu"
      $env.EDITOR = 'lean-nvim'
      $env.config.show_banner = false

      let zoxide_completer = {|spans|
        $spans | skip 1 | zoxide query -l ...$in | lines | where {|x| $x != $env.PWD}
      }

      let fish_completer = {|spans|
        fish --command $'complete "--do-complete=($spans | str join " ")"'
        | from tsv --flexible --noheaders --no-infer
        | rename value description
      }

      let external_completer = {|spans|
        let expanded_alias = scope aliases
        | where name == $spans.0
        | get -o 0.expansion

        let spans = if $expanded_alias != null {
          $spans
          | skip 1
          | prepend ($expanded_alias | split row ' ' | take 1)
        } else {
          $spans
        }

        match $spans.0 {
          z | zi | __zoxide_z | __zoxide_zi => $zoxide_completer
          _ => $fish_completer
        } | do $in $spans
      }

      $env.config.highlight_resolved_externals = true
      $env.config.edit_mode = "vi"
      $env.config.cursor_shape.vi_insert = "line"
      $env.config.cursor_shape.vi_normal = "block"
      $env.config.completions.external.enable = true
      $env.config.completions.external.completer = $external_completer
      $env.config.keybindings ++= [
        {
          name: completion_menu_or_next
          modifier: none
          keycode: tab
          mode: [ emacs, vi_normal, vi_insert ]
          event: {
            until: [
              { send: menu name: completion_menu }
              { send: menunext }
            ]
          }
        }
        {
          name: complete_history_hint
          modifier: control
          keycode: char_l
          mode: [ emacs, vi_insert, vi_normal ]
          event: {
            until: [
              { send: historyhintcomplete }
            ]
          }
        }
        {
          name: insert_newline
          modifier: control
          keycode: char_j
          mode: [ emacs, vi_insert ]
          event: { edit: InsertNewline }
        }
      ]

      $env.PROMPT_INDICATOR_VI_INSERT = { ||
        if $env.LAST_EXIT_CODE == 0 {
          $"(ansi blue): "
        } else {
          $"(ansi red): "
        }
      }

      $env.PROMPT_INDICATOR_VI_NORMAL = { ||
        if $env.LAST_EXIT_CODE == 0 {
          $"(ansi blue)> "
        } else {
          $"(ansi red)> "
        }
      }

      $env.PROMPT_COMMAND_RIGHT = { ||
        ""
      }

      $env.PROMPT_COMMAND = {||
        let ssh_info = if "SSH_CONNECTION" in $env {
          $"(whoami)@(hostname | str trim) "
        } else {
          ""
        }

        let dir = match (do -i { $env.PWD | path relative-to $nu.home-path }) {
          null => $env.PWD
          "" => "~"
          $relative_pwd => ([~ $relative_pwd] | path join)
        }

        let path_color = (if (is-admin) { ansi red_bold } else { ansi green_bold })
        let separator_color = (if (is-admin) { ansi light_red_bold } else { ansi light_green_bold })
        let path_segment = $"($path_color)($dir)(ansi reset)"

        let final_dir = $path_segment | str replace --all (char path_sep) $"($separator_color)(char path_sep)($path_color)"

        $"($ssh_info)($final_dir)"
      }

      # show a slightly different banner
      def show_banner [] {
        let ellie = [
          "     __  ,"
          " .--()°'.'"
          "'|, . ,'  "
          ' !_-(_\   '
        ]
        let s_mem = (sys mem)
        let s_ho = (sys host)
        print $"(ansi reset)(ansi green)($ellie.0)"
        print $"(ansi green)($ellie.1)  (ansi yellow) (ansi yellow_bold)Nushell (ansi reset)(ansi yellow)v(version | get version)(ansi reset)"
        print $"(ansi green)($ellie.2)  (ansi light_blue) (ansi light_blue_bold)RAM (ansi reset)(ansi light_blue)($s_mem.used) / ($s_mem.total)(ansi reset)"
        print $"(ansi green)($ellie.3)  (ansi light_purple)ﮫ (ansi light_purple_bold)Uptime (ansi reset)(ansi light_purple)($s_ho.uptime)(ansi reset)"
      }

      $env.config.hooks.env_change.PWD = ($env.config.hooks.env_change.PWD? | default []) ++ [
        {|_, after| if $env.ZELLIJ? != null { ${pkgs.zellij}/bin/zellij action rename-tab ($after | path basename) } }
      ]

      show_banner
    '';
  };

  home.packages = with pkgs; [
    bat
    fish # completions, see fish_completer above
  ];
}
