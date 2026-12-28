# For services that listen only on this host's Tailscale address. Binding it fails until tailscaled
# has put it on tailscale0, so the units in `boundServices` wait for it on every start.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.dotfiles.tailnet;
in
{
  options.dotfiles.tailnet = {
    ip = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "100.64.0.1";
      description = "This host's Tailscale IPv4 address.";
    };
    boundServices = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      description = "Systemd services, without `.service`, that bind `ip`.";
    };
  };

  config = lib.mkIf (cfg.boundServices != [ ]) {
    assertions = [
      {
        assertion = cfg.ip != null;
        message = "dotfiles.tailnet.boundServices needs dotfiles.tailnet.ip.";
      }
    ];

    systemd.services = {
      # No RemainAfterExit: it has to check again each time a service that needs it starts.
      tailnet-address = {
        description = "Wait for the Tailscale address ${toString cfg.ip}";
        after = [ "tailscaled.service" ];
        wants = [ "tailscaled.service" ];
        path = [ pkgs.iproute2 ];
        serviceConfig.Type = "oneshot";
        script = ''
          for _ in $(seq 60); do
            ip -4 -o addr show dev tailscale0 | grep -q "inet ${toString cfg.ip}/" && exit 0
            sleep 1
          done
          echo "tailscale0 has no ${toString cfg.ip} after 60s" >&2
          exit 1
        '';
      };
    }
    // lib.genAttrs cfg.boundServices (_: {
      after = [ "tailnet-address.service" ];
      requires = [ "tailnet-address.service" ];
    });
  };
}
