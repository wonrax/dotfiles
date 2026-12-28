# Ships the journal and host metrics to New Relic.
{ config, lib, ... }:
let
  cfg = config.dotfiles.vector;

  newRelic = {
    type = "new_relic";
    account_id = "4240358";
    license_key = "$NRIA_LICENSE_KEY";
    region = "eu";
  };
in
{
  options.dotfiles.vector = {
    enable = lib.mkEnableOption "shipping logs and metrics to New Relic";
    environmentFile = lib.mkOption {
      type = lib.types.path;
      description = "Environment file with NRIA_LICENSE_KEY.";
    };
  };

  config = lib.mkIf cfg.enable {
    systemd.services.vector = {
      serviceConfig.EnvironmentFile = cfg.environmentFile;
      # Since 0.57, Vector only fills in $NRIA_LICENSE_KEY below when this is set. Without it, New Relic
      # answers everything with 403, which Vector logs for the health check but not for what it sends.
      environment.VECTOR_DANGEROUSLY_ALLOW_ENV_VAR_INTERPOLATION = "true";
    };

    services.vector = {
      enable = true;
      journaldAccess = true;
      gracefulShutdownLimitSecs = 30;

      settings = {
        sources = {
          journald.type = "journald";
          vector_metrics.type = "internal_metrics";
          host_metrics = {
            type = "host_metrics";
            collectors = [
              "cpu"
              "disk"
              "filesystem"
              "load"
              "host"
              "memory"
              "network"
              "tcp"
            ];
          };
        };

        transforms = {
          # Adds the fields of structured messages to the event. The event's own fields win, so a log
          # line can't replace the message or the unit it came from. Without accept_standalone_key,
          # every word of a plain sentence would count as a field.
          journald_parsed = {
            type = "remap";
            inputs = [ "journald" ];
            source = ''
              structured, err =
                parse_syslog(.message) ??
                parse_common_log(.message) ??
                parse_key_value(.message, accept_standalone_key: false)
              if err == null {
                . = merge(structured, .)
              }
            '';
          };
          # Keeps a tenth of Vector's own logs, and everything else
          journald_sampled = {
            type = "sample";
            inputs = [ "journald_parsed" ];
            exclude = {
              type = "vrl";
              source = ''._SYSTEMD_UNIT != "vector.service"'';
            };
            ratio = 0.1;
          };
        };

        sinks = {
          newrelic_metrics = newRelic // {
            inputs = [
              "vector_metrics"
              "host_metrics"
            ];
            api = "metrics";
          };
          newrelic_logs = newRelic // {
            inputs = [ "journald_sampled" ];
            api = "logs";
          };
        };
      };
    };
  };
}
