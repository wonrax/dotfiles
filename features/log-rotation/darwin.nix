# Trims the log files of launchd agents every night. A module that writes one adds it to
# dotfiles.rotateLogs.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  rotateLogs = pkgs.writeScript "rotate-logs.nu" ''
    #!${pkgs.nushell}/bin/nu

    let logs = '${builtins.toJSON config.dotfiles.rotateLogs}' | from json

    $logs | transpose path lines | each {|row|
      if ($row.path | path exists) {
        ${pkgs.coreutils}/bin/tail -n $row.lines $row.path | save -f $"($row.path).tmp"
        mv $"($row.path).tmp" $row.path
      }
    }
  '';
in
{
  options.dotfiles.rotateLogs = lib.mkOption {
    type = lib.types.attrsOf lib.types.int;
    default = { };
    example = {
      "/tmp/some-agent.log" = 1000;
    };
    description = "Log files to trim, and how many lines to keep of each.";
  };

  config.launchd.user.agents.rotate-logs.serviceConfig = {
    ProgramArguments = [ "${rotateLogs}" ];
    StartCalendarInterval = [
      {
        Hour = 0;
        Minute = 0;
      }
    ];
  };
}
